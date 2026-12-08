# mcp_bridge

The HTTP bridge fivem-dev-mcp uses to run code inside the server and the game. It answers loopback requests only and
requires a token. Anyone holding the token can run any Lua on the server, so keep it on a development server on your
own PC. Never install it on a live server, a VPS or a server other people join.

## Install

1. Copy this folder into the server `resources` directory.
2. Generate a token with `openssl rand -hex 32` (or in PowerShell
   `[Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))`).
3. Add to `server.cfg`. Use `set` so the values stay on the server:

```
set mcp_bridge_token "<placeholder: 64 hex chars from openssl rand -hex 32>"
set mcp_bridge_dev "true"
ensure mcp_bridge
```

4. Give the same token to the MCP server as `MCP_BRIDGE_TOKEN` or `bridgeToken` in its config.

Do not use `setr` (every player receives the value) or `sets` (the public server list shows it).

Base URL: `http://127.0.0.1:30120/mcp_bridge/<route>`, header `X-MCP-Token: <token>`.
Routes: `GET /ping /events /resources`, `POST /exec /test /screenshot /player /command /input /world`.

## Settings

| Convar or ace | Default | Meaning |
| --- | --- | --- |
| `mcp_bridge_token` | none | Required. At least 32 characters, at least 8 different characters, not a short repeated pattern, no run like `abcdefgh`, `12345678` or `qwertyui`, and not an example or placeholder value. |
| `mcp_bridge_dev` | off | `"true"` enables the dev routes: `/exec`, `/test`, `/screenshot`, `/command`, `/input`, `/world` and the `/player` actions. |
| `mcp_bridge_framework` | `auto` | `auto`, `qbx`, `qb`, `esx`, `ox` or `none`. Picks the framework adapter. A forced value whose resource is not started keeps that name, sets `ready` to false and player actions answer `framework_unavailable`. It never falls back to another framework. An unknown value counts as `auto` with a warning in `/ping`. |
| `mcp_bridge_allow_os` | off | `"true"` lifts the exec sandbox on the server (see below). Never applies on clients. |
| `mcp_bridge_trust_linklocal` | off | `"true"` trusts players with a `169.254.x.x` endpoint. |
| `mcp_bridge_max_players` | `2` | Dev routes lock when more players are online. |
| `mcp_bridge_allow_remote_players` | off | `"true"` keeps dev routes open with untrusted players online and lets them be targeted. |
| ace `mcp_bridge.dev` | none | Marks a player as trusted. |
| ace `mcp_bridge.report` | none | Lets a player send client reports, nothing more. |

All convars are read with `GetConvar` on the server. Changes to them apply on the next request, no restart needed.

## How a request is checked

The bridge checks each request in this order and stops at the first failure:

1. The peer address must be `127.0.0.1` or `::1`.
2. Any proxy or CDN header is refused: `Forwarded`, `Forwarded-For`, `Via`, `Client-IP`, `X-Host`,
   `True-Client-IP` and every header whose name starts with `X-Forwarded`, `X-Real`, `X-Original`, `X-Client`,
   `X-Cluster-Client`, `X-Originating`, `X-Remote`, `X-Proxy`, `X-Envoy`, `CF-`, `Fastly-`, `Akamai-` and similar.
3. Every request is refused with `bridge_disabled` (`reason: proxy_setup`) while `server.cfg` sets
   `sv_proxyIPRanges`, `sv_forceIndirectListing`, `sv_listingHostOverride` or `sv_listingIpOverride`.
4. `Host` must be `127.0.0.1`, `localhost` or `[::1]`, with or without a port. Requests with `Sec-Fetch-Site`,
   `Sec-Fetch-Mode` or a non-loopback `Origin` are refused as browser requests.
5. The configured token must be present and strong.
6. `X-MCP-Token` must be present (a missing header gets 401 and is not counted) and must match. After 10 wrong
   tokens within 60 seconds, wrong tokens get 429 for 60 seconds, doubling for each new lock within an hour up to
   15 minutes. The correct token keeps working during the lock, so a local program sending junk cannot lock the
   developer out. Guessing stays out of reach because the token must be 32+ random characters.
7. Dev routes need `mcp_bridge_dev` and no active dev lock.

The dev lock is on while a player who is not trusted is online (unless `mcp_bridge_allow_remote_players` is on), or
while more than `mcp_bridge_max_players` players are online. A player is trusted when their endpoint is loopback, one
of the addresses the MCP server lists in `X-MCP-Local-Addrs` (kept for 15 minutes after the last authenticated
request), a `169.254.x.x` address with `mcp_bridge_trust_linklocal` on, or when they have the `mcp_bridge.dev` ace.

## Errors

Every error body is JSON: `{ "ok": false, "error": "<code>", "message": "..." }` plus the extra fields below.

| HTTP | error | Extra fields | Meaning |
| --- | --- | --- | --- |
| 403 | `forbidden` | `reason`: `loopback`, `proxy`, `host` or `browser` | request did not come straight from this machine |
| 429 | `too_many_failures` | `retryAfterSec` | a wrong token while the token lock is on |
| 503 | `bridge_disabled` | `reason`: `no_token`, `weak_token` or `proxy_setup` | fix `mcp_bridge_token`, or remove the bridge from a proxied server |
| 401 | `unauthorized` | | wrong or missing `X-MCP-Token` |
| 404 | `not_found` | | unknown route |
| 403 | `dev_mode_off` | | set `mcp_bridge_dev "true"` |
| 423 | `dev_locked` | `lockReason`, `players`, `untrustedPlayers` | someone else is online |
| 403 | `target_untrusted` | | the requested player is not trusted |
| 400 | `player_required` | | more than one candidate, pass `player` |
| 400 | `command_refused` | | `/command` blocked a config, ACL, secret or bridge lifecycle command |
| 409 | `input_busy` | | that player already has an `/input` request running |
| 429 | `rate_limited` | `retryAfterSec` | more than 5 `/input` requests in one second |
| 400 | `command_unknown` | | the client has no such command registered, or `/world` was told to use a server command that is not allowed |
| 409 | `world_busy` | | that player already has a `/world` request running |
| 409 | `limit_reached` | | 10 spawned entities are alive, or 50 were spawned since the bridge started |
| 422 | `model_not_loaded` | | the model is unknown or did not load within 3 seconds |
| 400 | `too_far` | | the spawn point is more than 200 m from the player |
| 409 | `no_waypoint` | | a waypoint teleport and no waypoint is set |
| 409 | `target_unavailable` | | the target resource is not started |
| 400 | `bad_request` | | bad input, or no POST body within 5 seconds |
| 503 | `framework_unavailable` | | `/player` needs a framework that is not started, or the forced one is not |
| 501 | `not_supported` | | this framework or inventory cannot do that `/player` action, the message names both |
| 409 | `player_not_loaded` | | a `/player` write for a player with no loaded character |

The older codes `compile_error`, `timeout`, `player_not_found`, `resource_not_started`, `screenshot_unavailable`,
`unknown_action`, `internal` and `lua_error` are unchanged. `lua_error` comes with HTTP 200 and `ok: false`.

## /ping

`GET /ping` returns `version: 2`, `serverTime`, `players` as `{ id, name, trusted }` (names have control characters
removed and are cut to 64 characters) and a `security` object with `devMode`, `devLock`, `lockReason` (only while
locked), `players`, `untrustedPlayers`, `maxPlayers`, `osAccess`, `execLimits`, `trustLinkLocal`,
`allowRemotePlayers`, `localAddrsKnown` and `inputLimits` (`maxHoldMs`, `maxControls`, `maxControlId`, `perSecond`,
`commandMaxLen`) and `worldLimits` (see `/world`). The top level also has `features`, a list of strings: `input`, `player`, `world`, `canary`, `bootid` and `flushmark`. It also has `bootId`, a random 16 character id that changes every time the bridge starts, and `eventSeq`, the number the next event of the ring will get. The MCP server compares them between calls to notice a bridge restart and to drop any proof it holds for the old run. `bootId` is not a secret and gives no access.

`framework` describes what the bridge found: `name` (`qbx`, `qb`, `esx`, `ox` or `none`), `resource`, `version`
(from the resource metadata, at most 32 characters), `ready` (the resource is started, always true for `none`),
`forced` (the convar is set to something other than `auto`), `inventory` (`ox_inventory`, `qb-inventory`, `esx` or
null) and `warning` when the convar is invalid or names a resource that is not started. `/ping` only calls
`GetResourceState` and `GetResourceMetadata` for this, never an export.

## /flushmark

`POST /flushmark` is used by the server JS flush barrier of `restart_and_verify`. It takes the same token, dev mode and
dev lock checks as the other dev routes and accepts only `nonce`, exactly 16 lower case hex characters, chosen by the
MCP server. Anything else is `bad_request`. The route prints one fixed line to stdout (`MCP-FLUSH`, the nonce, the word
stdout and a note that it is a test line) and calls the export `flushMark` of `server/flush.js`, which writes one fixed
line to the STDERR stream of the node process. The caller cannot choose any other text and nothing is run as code. The reply
is `{ ok, printed, stderr }`, and `stderr` is false when the node part is not running. At most 12 marks per minute, then
`rate_limited` with `retryAfterSec`. `flush.js` checks the nonce again and has its own limit of 12 calls per 10 seconds,
because any resource can call an export. The bridge now contains one JS file, so it is also a server JS resource.

## /input

`POST /input` presses game controls or runs a client console command on a trusted player. It needs `mcp_bridge_dev`,
no dev lock and a trusted target, checked in that order, like `/exec`.

Body: `kind` is `control`, `command` or `probe`, plus optional `player`.

- `control`: `controls` is 1 to 4 distinct control ids from 0 to 360. `holdMs` is 0 to 2000 (default 100). The client
  sets each control to full value every frame, with a wait on every frame and a cap of 240 frames, then reports for
  each control whether it was pressed, just pressed or just released.
- `command`: `command` is 1 to 64 characters from letters, digits, `_ . : -`, with an optional leading `+`. It must
  not start with `-` or `~`. A `+name` command runs `+name`, waits `holdMs` in steps of at most 50 ms and always runs
  `-name` afterwards. A plain name runs once. If the client has no such command registered, the answer is
  `command_unknown` and nothing runs. `GetRegisteredCommands` lists `+name` and `-name` with their sign, so the full
  name is looked up (a bare `name` also counts, for builds that list it without the sign). Older bridge copies only
  looked up the bare name and answered `command_unknown` for every `+` command. The reply has `registered` and, for a
  `+name`, `releaseRegistered` for the `-name` part.
- `probe`: runs nothing. It returns `nuiFocused`, `pauseMenu` and the screen size. Boolean natives are read through
  `U.nativeTrue`, because `IsNuiFocused` returns the number 1 on some game builds.

`nuiFocused` and `pauseMenu` are read before the press. `control` and `command` replies also carry
`nuiFocusedAfter`, read two frames after the press, because `SetNuiFocus` takes effect a frame later. A script that
opens its page after a server answer can take longer than that.

Refused with `command_refused`: anything `guardCommand` blocks, and the client verbs `quit`, `exit`, `disconnect`,
`connect`, `bind`, `rbind`, `unbind`, `unbindall`, `exec`, `set`, `seta`, `sets`, `setr`, `loadlevel`, `nui_devtools`
and the prefixes `net_`, `cl_`, `cfx_` and `mcp`.

Only one request per player runs at a time (409 `input_busy`), and at most 5 requests per second are accepted
(429 `rate_limited`, with a `Retry-After` header). The server waits `holdMs` plus 3000 ms for the client.

The client accepts the event only from the server. The server sends a new table of validated values. No Lua code is
sent and no code is run. The reply has `untrusted: true` because it comes from the player's game. Each accepted
request adds one `input` line to the event log.

## /world

`POST /world` moves the player, aims the camera, reads and spawns entities and holds a target key on a trusted
player. It is checked like `/input`: `mcp_bridge_dev`, no dev lock and a trusted target, in that order, then the
body is validated into a new table of known fields. Unknown fields are never copied. The client gets the event
`mcp_bridge:world` only from the server, validates the table again and answers in a fixed shape that the server
cuts down again (numbers rounded to 3 decimals, strings without control characters and cut to 64 characters, at most
50 entity rows). The reply has `untrusted: true`. The server also limits `method` and `fallbackFrom` in a teleport reply to fixed words
and drops a `commandSkipped` that a client sends, so game text never reaches the tool's own lines.

Body: `action` is one of the following, plus optional `player`.

- `teleport`: `mode` is `coords` (`x`, `y`, optional `z`, `heading`, `ground`, `keepVehicle`) or `waypoint`. `x` and
  `y` are within 16000, `z` from -500 to 3000. `prefer` is `auto`, `command` or `native`. The server decides the
  method and a client never gets it from the request. The command path (`tp` or `tpm` run as the player) needs
  qb-core started and no qbx_core, the command registered by qb-core, the `command.tp` or `command.tpm` ace for the
  player, a z with no ground lookup, and no 0 axis. Otherwise the reply has `teleport.commandSkipped` with one of
  `no_qb_core`, `not_registered`, `no_ace`, `needs_ground`, `zero_axis` or `forced`. `prefer: "command"` with a skip is
  `command_unknown`. The bridge never grants an ace. The command text is built from the validated numbers only.
  The reply has `teleport` with `method`, `fallbackFrom`, `from`, `goal`, `to`, `heading`, `distance`, `arrived`,
  `groundFound`, `inVehicle`, `keptVehicle`, `falling` (the player fell through the map after the move and was put back where the teleport started, `arrived` is then false) and `serverCoords` (what the server reads for the player, which can lag a
  few hundred ms). The server waits 30 seconds, because a ground search or `/tpm` can take that long.
- `waypoint`: `op` is `get`, `set` (with `x`, `y`) or `clear`. The reply has `waypoint` with `exists`, `x`, `y`.
- `look`: `aim` has exactly one of `x,y,z`, `netId`, `spawnId` or `model` (with `radius`, default 30, at most 100).
  Optional `offsetZ` (-5 to 5), `turnPed` and `rayLength` (2 to 50). The client turns the gameplay camera for at most
  45 frames, then casts the ray qb-target casts and reports `aim` with the angle errors, `aimed`, the hit and
  `hitIsTarget`.
- `list`: optional centre `x,y,z`, `radius` (1 to 100, default 20), `types`, `models` (at most 10), `limit` (1 to 50,
  default 20) and `includePlayers`. The scan stops after 5000 entities per pool. The reply has `total` and
  `entities`.
- `spawn`: `kind`, `model`, `x`, `y`, `z`, optional `heading`, `freeze`, `ground`, `networked`. At most 10 alive and 50 per
  start (`limit_reached`, checked on the server and again in the client), within 200 m (`too_far`), the model must
  exist, match the kind and load within 3 seconds (`model_not_loaded`).
- `delete`: `spawnId` or `all: true`. Only ids the bridge handed out are known. Nothing else is ever deleted. Before
  it deletes, counts or aims at a spawn, the client checks that the stored handle still has the same entity type and
  model (and the same network id for a networked spawn). On a mismatch the entry is dropped and nothing is touched.
  The reply then has `gone`, a list of those ids next to `deleted` and `failed`. Every spawned entity is also deleted
  when the bridge client script stops.
- `targetOpen` and `targetRelease`: `res` is `qb-target` or `ox_target`. `command` is one of `+playerTarget`,
  `playerTarget` or `+ox_target`, a fixed list. The client aims at `aim`, runs the command, waits up to `waitMs`
  (100 to 3000) for a target, presses the focus control for four frames and keeps the key held until
  `targetRelease` or `holdMs` (1000 to 10000, default 8000), then runs the matching `-` command once. The hold runs
  after the reply and does not count as a request. The release is also run when the bridge client stops.

One request per player at a time (409 `world_busy`, `targetRelease` excepted) and at most 5 requests per second
(429 `rate_limited`). Each accepted request adds a `world <action> player <id>` line to the event log. The server
waits 3 to 30 seconds for the game, depending on the action.

Upgrade note: this version adds `client/world.lua`. Copy the folder over the installed one, then run `refresh` and
`ensure mcp_bridge` in the server console. Without `refresh` the new file is not found and `/world` times out.
`/ping` lists `world` in `features` once the new bridge runs.

The client checks teleport results with a second read. After the move it waits until the player has stopped (at least
300 ms, the collision around the player is loaded, the player is not in the air and has not moved more than 5 cm for
200 ms) and at most 500 ms, then reads the coords again. A fall or a push out of a building keeps it waiting the full
500 ms. The reply has `settled` (that second read) and `drift` (its distance from `to`), and `arrived` is true only when the
distance to the goal is under 2 m (3 m for a waypoint) and `drift` is under 2 m. A point inside a building or under a
surface can make the game push the ped out after the move, and `arrived` is then false. The ground search stops after
24 seconds (`TELEPORT_BUDGET_MS`) and the command wait is at most 8 seconds (5 for `/tp`), so the client answers before the server
stops waiting.

## /player

`POST /player` reads or changes a player on the framework the bridge found. Detection order is Qbox, QBCore, ESX,
ox_core, then none. Qbox comes first because `qbx_core` also provides `qb-core`. Items go through `ox_inventory` when
it is started, except on QBCore, where `qb-inventory` wins when both run. ESX without ox_inventory uses its own
inventory, unless `Config.CustomInventory` is set. Then the bridge has no inventory adapter and item writes answer
`not_supported`.

Job, gang and item definitions are read fresh on every request, so jobs and items added at runtime (ESX
`RefreshJobs` and `RefreshItems`, QBCore `AddJob` and `AddItem`) are seen at once. Only the player lookup functions
are cached, until the framework restarts or announces a change (`QBCore:Server:UpdateObject`, `esx:jobsRefreshed`).

Actions: `get`, `setJob`, `setGang`, `addMoney`, `removeMoney`, `addItem`, `removeItem`, `items` and `jobs`. `get` and
every write need `mcp_bridge_dev`, no dev lock and a trusted target, like `/exec`. `items` and `jobs` only list
definitions and stay open, also while the dev lock is on. They return no player data.

Request fields:

| Field | Used by | Rule |
| --- | --- | --- |
| `action` | all | one of the actions above |
| `player` | get and writes | server id, same rules as `/exec` |
| `job`, `gang` | setJob, setGang | letters, digits, `_` and `-`, at most 64 |
| `grade` | setJob, setGang | integer 0 to 100, default 0 |
| `onDuty` | setJob | `true` or `false`, optional. Sets duty after the job on QBCore and Qbox (`SetJobDuty`) and ESX (third `setJob` argument). ox_core answers `not_supported` |
| `moneyType` | add and removeMoney | letters, digits and `_`, at most 32, must be an account `get` shows |
| `amount` | money, items | money 1 to 1000000000 (required), items 1 to 10000 (default 1) |
| `reason` | money, items | at most 100 bytes of UTF-8 (a Turkish letter counts 2), default `mcp_bridge` |
| `item` | add and removeItem | letters, digits, `_`, `-` and `.`, at most 64 |
| `metadata` | addItem | JSON object, depth 3 at most, 2048 bytes at most, refused by the ESX built-in inventory |
| `query`, `limit` | items, jobs | substring of name or label (64 characters), limit 1 to 1000, default 50 |

Bad input answers `bad_request` before any framework call. A success answer is
`{ ok: true, action, framework, inventory, data }`.

`get` data has `source`, `framework`, `inventory`, `loaded`, `name` (the character name when loaded, else the account
name), `accountName`, `ids` (`charId`, `stateId` on ox_core, `license`, `license2`, `fivem`, `discord`, never the IP),
`job` (`name`, `label`, `grade`, `gradeLabel`, `onDuty`), `gang` (`name`, `label`, `grade`, null on ESX, ox_core and
none), `accounts` (for example `cash`, `bank`, `crypto`, `black_money`, at most 20), `status` (`hunger`, `thirst`,
`stress`, `armor` from 0 to 100, `isDead`, `inLastStand`), `coords` (`x`, `y`, `z`, `heading`, null without OneSync)
and `items` (`name`, `label`, `count`, `slot`, `metadata`, sorted by slot then name, at most 300 with
`itemsTruncated`). Item metadata over 512 bytes of JSON is dropped and the item gets `metadataDropped: true`. `items`
is null when there is no inventory adapter. Failed sub-reads leave their field null and add a line to `warnings`.
`get` on a player with no character answers `loaded: false` instead of an error.

A write answers `{ success, reason }`. Reasons: `invalid_job`, `invalid_grade`, `invalid_gang`, `invalid_item`,
`invalid_account`, `not_enough`, `inventory_full`, `unsupported_metadata` (metadata on the ESX built-in inventory,
which cannot store it), `partial` (qb-inventory removed some of the items and then refused), `rejected`, or a plain
ox_inventory reason code.

Notes per framework. On qb-inventory the item name is lowercased before every call, and `removeItem` takes from each
slot in turn, so unique items spread over several slots can be removed in one call. qb-inventory adds a stackable
item to a stack the player already has and keeps that stack's metadata, so metadata passed with it is lost. The
answer is still `success`. The MCP server reads the inventory back and reports it. QBCore `SetJob` puts the player on
duty, so pass `onDuty: false` to keep them off duty. On ESX `setJob` passes the current `onDuty` value unless `onDuty`
is given, so duty does not change by itself. On ox_core the job comes from `getGroupByType`, which returns one
`{ name, grade }` array.

`items` returns `{ name, label, weight }` sorted by name. `jobs` returns `{ name, label, grades }` sorted by name,
with at most 30 grades each.

With no framework, `get` returns the account name, ids and coords, `items` works only when ox_inventory is started,
and every other action answers `framework_unavailable`. `setGang` works only on QBCore and Qbox. On ox_core, bank add
and remove answer `not_supported`.

QBCore with qb-inventory was tested live, reads and writes (money, items with and without metadata, setJob with and
without `onDuty`, setGang and the error answers). Qbox, ESX and ox_core were written from their source code and were
not tested live.

## The exec sandbox

`/exec` code runs in its own environment that falls back to the bridge's globals. Without `mcp_bridge_allow_os`:

- There is no `io`, `package`, `debug`, `require`, `dofile`, `loadfile`, `loadstring`, `getfenv` or `setfenv`. `os`
  only has `time`, `clock`, `date` and `difftime`. `load` only takes text chunks and runs them in the same sandbox,
  under the same limits.
- `SaveResourceFile`, `StartResource`, `StopResource`, `PerformHttpRequest`, `SetHttpHandler`,
  `RegisterConsoleListener` and `Citizen.InvokeNative` are missing.
- `ExecuteCommand` refuses what `/command` refuses (config, ACL, secret and bridge lifecycle commands).
- `GetConvar` and its typed variants return the default for names that contain `password`, `token`, `secret`,
  `licensekey`, `apikey` or `connection_string`. `SetConvar` and its variants refuse those names and `sv_*`,
  `rcon_*`, `txa*` and `mcp_bridge_*`.
- `LoadResourceFile` refuses paths with `..`, a leading slash or a drive letter.

With `mcp_bridge_allow_os` on, none of this applies and the token is full control of the machine.

These filters keep shell, file and config access off by default and stop an agent that was talked into a command.
They are not a security boundary: sandboxed code can still call the exports of other resources (a database resource,
for example), so never share the token.

Limits that always apply, on the server and on clients:

- The chunk is stopped when it runs past `timeoutMs` (default 5000, at most 30000), even inside `pcall` or a
  coroutine. Threads (`CreateThread`, `SetTimeout`), event handlers and other functions the chunk defines are stopped
  after 5 seconds without yielding. FiveM's Lua has no `debug.sethook`, so the bridge puts a check into every loop
  body, function body and `goto` of the chunk before it compiles it. Time spent inside a single native or library
  call is not counted.
- Lua memory may grow by at most 256 MiB during a run, and `string.rep` refuses results over 16 MiB.

Other notes:

- `x = 1` stays local to the call. `_G.x = 1` keeps a value between calls, but cannot replace a global the bridge
  defined itself. An expression is tried as `return <code>` first.
- Chunks run in mcp_bridge's own Lua state. Globals of other resources are not visible, so use their exports.
  A table returned by an export is a copy taken at the call. A player object's functions still change the real
  player, but its `PlayerData` keeps the old values. Call `GetPlayer` again to read a value after a write.
  `QBCore` is filled in from `exports['qb-core']:GetCoreObject()` when qb-core is started (Qbox with its qb bridge
  counts), and `ESX` from `exports.es_extended:getSharedObject()` when es_extended is started. Both are the objects
  the exports return, so they add no access. Use `exports.qbx_core` and `exports.ox_core` directly.

## Client results

Results that come back from a player's game are player-controlled. The bridge cuts them to a fixed shape and size
before passing them on. `/exec` with `side: "client"` adds `untrusted: true`. `/test` adds `clientReported` and a
`source` field (`server` or `client`) on every result. The client only accepts exec and test requests sent by the
server, not events triggered by another local script.

## Testing a resource

Add to the fxmanifest of the resource under test:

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
end, { side = 'client' })   -- omit side to run on both sides
```

Helpers: `eq`, `neq`, `truthy`, `falsy`, `wait(ms)`. The bridge calls the `mcp_tests` export of the resource on the
requested side. A resource with no registered tests gives `NO_TESTS`.

## Other notes

- A client request with no `player` works only when exactly one player is online and that player is trusted.
- The client has no console listener, so the bridge cannot capture client console output. The MCP server reads that
  from the F8 console port. A script can forward its own errors with `exports.mcp_bridge:reportError(text, resource)`.
- Client reports are accepted from trusted players and from players with the `mcp_bridge.report` ace:
  `add_ace identifier.license:xxx mcp_bridge.report allow`. They are capped at 5 lines per report, 500 characters per
  line, 20 lines per second per player and 200 lines per minute in total. They never count as a signal that a
  resource started.
- `/command` refuses to stop, start, restart or ensure `mcp_bridge` or any `[category]`, and refuses `exec`, `set`
  and its variants, ACL and listener commands, `rcon_*`, `sv_*`, `txa*` and secret convar names.
- Client requests carry ids with 124 random bits. A request waiting for a player ends with `player_not_found` as
  soon as that player leaves, so a new player who gets the same server id cannot answer it.
- Do not put the server behind a reverse proxy or tunnel while this resource is installed. A proxy that adds no
  headers (`proxy_pass` or a plain TCP forwarder) makes outside requests look like loopback, and then only the token
  and the dev lock remain.
