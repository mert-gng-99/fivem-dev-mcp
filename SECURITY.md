# Security

## Scope

fivem-dev-mcp is a tool for a FiveM development server that runs on your own PC, with you as the only player. It
gives an AI agent the same power you have at the server console. It is not built for a live server, a VPS, a shared
host or any server other people join.

Whoever holds the bridge token can run Lua on the server, read and write resource files through natives and use the
server console. With `mcp_bridge_allow_os` on they can also run shell commands on the machine. Treat the token like
the password of your Windows account.

## Threat model

The project tries to keep these people from running code, reading secrets or taking the server down:

1. Someone on the network or the internet who can reach port 30120.
2. A player who joins the server, including one with a modified client.
3. Text that ends up in logs, chat, player names or resource files and tries to steer the AI agent.
4. Someone who installs the bridge on a real server by mistake.

It does not try to protect against someone who already has the token, the RCON password or a login on your PC.

## Safe defaults

- The bridge answers loopback requests only. It refuses any proxy or CDN header (every `X-Forwarded-*`,
  `X-Real-*`, `X-Original-*`, `X-Client-*`, `CF-*`, `Forwarded`, `Via` and similar), a non-loopback `Host`, and
  requests that look like they come from a web page.
- It refuses every request while `server.cfg` sets up a proxy or relay (`sv_proxyIPRanges`,
  `sv_forceIndirectListing`, `sv_listingHostOverride`, `sv_listingIpOverride`).
- It refuses every request while the token is missing, shorter than 32 characters, made of fewer than 8 different
  characters, a short repeated pattern, contains a run like `abcdefgh` or `qwertyui`, or looks like an example value.
  The MCP server applies the same rules.
- After 10 wrong tokens in 60 seconds, wrong tokens get 429 for 60 seconds (longer when it repeats). Requests with no
  token are not counted and the correct token keeps working, so a local program cannot lock the developer out.
- Dev routes (`exec`, `test`, `screenshot`, `command`, `input`, `world` and the `/player` actions) are off until
  `mcp_bridge_dev` is set. items and jobs list definitions only and stay open without dev mode and while the dev lock
  is on. They return no player data. Every player read or write needs dev mode and a trusted target.
- The ESX and QBCore globals in exec are the same objects their exports return. They add no access.
- A player write is checked before it reaches the framework: names must match a short pattern, amounts have limits,
  item metadata is capped at depth 3 and 2048 bytes, jobs and grades must exist, and `onDuty` must be a boolean and
  only goes with setJob. The framework you run still
  decides what a write does.
- Dev routes lock while a player from another machine is online or while more than two players are online.
- Tools cannot target a player who is not trusted. A pending request to a player ends when that player leaves, and
  request ids are random, so another player cannot answer it.
- Lua sent to `exec` runs in a sandbox with no `io`, `os.execute`, `require`, `package` or `debug`, no file writes,
  no resource start or stop, no HTTP, no `Citizen.InvokeNative` and no secret convars. Its `ExecuteCommand` refuses
  the same commands as `server_command`. Clients never get the OS functions.
- Every `exec` chunk is stopped at its timeout, and code it leaves behind (threads, handlers) is stopped after 5
  seconds without yielding, so a loop cannot freeze the server or the game.
- Replies from a player's game are cut to a fixed size and marked as coming from the client.
- The MCP server only talks to `127.0.0.1`, `::1` or `localhost` and refuses weak or placeholder secrets.
- Console commands that change config, ACLs or listeners or that read secrets are refused, both in the MCP server
  and in the bridge. Dangerous F8 commands are refused too.
- Log lines, F8 output, player names and file contents reach the agent inside an `UNTRUSTED_LOG` frame with control,
  format and other invisible characters escaped. Tool output is redacted for the configured secrets and common key
  formats, including database passwords in connection strings.
- `wait_for_log` regexes run on a linear-time engine, so a log line cannot make a pattern hang the MCP server.
- `restart_and_verify` does not trust a "Started resource" line that only appears in `fxserver.log`: the bridge has
  to confirm it.
- Log cursors are signed, so a forged cursor cannot point the tools at another file.
- `/flushmark` (the server JS flush barrier) is a dev route that passes the same token, dev mode and dev lock checks. It
  takes only a 16 character lower case hex nonce, writes fixed lines with it to stdout and to the node STDERR stream, runs
  no text of the caller and is limited to 12 per minute. The barrier is off unless a local validation record exists for
  the exact FXServer build and log file.
- `/input` is a dev route behind `mcp_bridge_dev`, the dev lock and the trusted player rule. The MCP server also
  refuses every input tool unless the bridge answers, dev mode is on, the dev lock is off, remote players are not
  allowed, no untrusted player is online and a player is in game.
- The client takes `/input` only from the server and gets a new table of fixed values: control ids 0 to 360, at most
  4 of them, a hold of at most 2 seconds, at most 5 requests per second and one at a time per player. It never gets
  Lua. The client checks the values again and waits on every frame of a hold.
- `/world` (teleport, camera aim, entity list and spawn, target key hold) is a dev route like `/input` and takes the same
  checks in the same order. The client gets a new table of validated numbers and fixed words, never Lua or free text.
  The only commands it runs are `tp` and `tpm`, built from numbers, and a fixed list of target key commands with
  their `-` parts. The server picks the teleport path from the registered commands and the player's ace and never
  grants one. Caps: 10 spawned entities alive, 50 per bridge start, 200 m, one entity per request, list radius 100
  and 50 rows, a target hold of at most 10 seconds that the client releases on its own, 5 requests per second. Delete,
  the alive count and the `spawnId` aim only use a stored handle after checking that it still has the same entity type,
  model and network id. A mismatch drops the entry, reports it as `GONE` and touches nothing. Spawned entities are
  deleted when the bridge stops. Replies are cut to a fixed shape and shown as untrusted data. Option
  labels and other page or client text never go into the tool's own lines, only into the untrusted block. The
  teleport method and skip reason are cut to fixed words on the server, and a client cannot add its own. A teleport
  counts as arrived only when a second read after the player has stopped (at most half a second later) is still within 2 m, and the client stops its ground
  search before the server gives up (24 s against 30 s).
- Client events are not a trust boundary. A cheat tool on a player's own machine can fire the bridge's client events
  and move or aim that same player, as it could with its own natives. The server side does not trust the client: a
  reply is only taken from the player it was sent to, for a pending random request id, and cut to a fixed shape.
- Key mapping commands pass the same console guard as `/command` and an F8 deny list (`quit`, `connect`, `bind`,
  `exec`, `set` and its variants, `nui_devtools`, `net_*`, `cl_*`, `cfx_*`, `mcp*` and similar). A `+name` command
  is always followed by `-name`.
- Text typed with `nui_type` that starts with `/` passes the same guards, because a chat box runs such text as a
  console command and a semicolon chains commands. This holds for every field, since the tool cannot know which field forwards
  to the console.
- NUI access only talks to `127.0.0.1`, only to a debugger that reports CitizenFX, only to the FiveM root page and
  its resource frames. It uses a short list of debugger methods and fixed page scripts, and offers no way to run free
  JavaScript. The list has `Page.captureScreenshot` for the UI image of `screenshot`. The client refuses it with any
  parameters other than `format: "png"` and `fromSurface: true`. A `clip` would make Chromium set a short viewport
  emulation on the page, and `fromSurface: false` got no reply in a live probe, after which the game closed (the cause
  was not proven). So the capture only reads pixels, sets no emulation override and runs no page script. One capture
  is sent per call. A smaller copy is made in Node, not by a second capture. The reply may be up to 48 MiB while the
  capture is pending, other replies 1 MiB. The PNG is decoded only up to 16.6 million pixels. It is flattened and
  saved under `.cache/screenshots` with a fixed name pattern. Every screenshot result says that text drawn in the
  images is untrusted. Page text and field values reach the agent as untrusted data. Tag names from a page are cut to 30
  characters of `a-z`, `0-9` and `-` before they appear in any message.
- The input tools work in the background by default. No code path touches window focus or sends OS input unless the
  `allowOsInput` config flag is on and the call passes `via: "os"`. With the flag off the input helper is not even
  started. The game window is only brought to the front when the call also passes `bringToFront: true`.
- OS input only goes out while the FiveM game window is in front. The process name and the foreground window are
  checked before each key press, click and character. Before each mouse button event the game window must also be the
  window under the click point, and each event carries its own position. Clicks outside the screenshot or within 2
  pixels of the window edge are refused. It never sends Alt, the Windows keys, F4, F12, Delete, PrintScreen,
  Ctrl+Esc, Shift or Ctrl alone or Ctrl+Shift, caps text at 200 characters and always releases held keys. The release
  is a key-up only and is sent even if the user switched windows during a hold, so a key cannot stay stuck.
- The OS input helper and the URL opener start Windows PowerShell by its full path under `SystemRoot`, from the temp
  folder, so a `powershell.exe` in the working folder is never run.
- A key press that was delivered, or may have been (a late answer from the game, a key event already sent into the
  page), is never repeated on another input path.

## Do not

- Do not install `mcp_bridge` on a server other people join.
- Do not use `setr` or `sets` for `mcp_bridge_token` or `rcon_password`.
- Do not put the server behind a reverse proxy or tunnel (nginx, Caddy, cloudflared, playit and the like) while the
  bridge is installed. A plain TCP forwarder that adds no headers makes outside requests look like loopback. Then
  only the token, the token lock and the dev lock are left.
- Do not open UDP 30120 to the internet while `rcon_password` is set. RCON is plain text.
- Do not turn on `mcp_bridge_allow_os` or `mcp_bridge_allow_remote_players` and leave them on.
- Do not commit `fivem-dev-mcp.config.json` or a `server.cfg` that holds real secrets.

## Known limits

- The token is full Lua access on the server, even inside the sandbox. The sandbox filters stop mistakes and an agent
  that was talked into something, but sandboxed code can still call the exports of other resources (a database
  resource, for example). With `mcp_bridge_allow_os` on there are no filters at all.
- The exec time limit counts Lua code from the chunk. Time spent inside a single native or library call (a huge
  pattern match, for example) is not counted.
- If something forwards outside traffic to the server without adding headers, the loopback check is bypassed. The
  token strength and the dev lock still apply. The token lock does not slow down guessing (the correct token always
  works), which is why the token must be long and random.
- Results of `exec_lua` on a client and client test results come from the player's game. A modified client can
  return anything. The bridge limits their size and marks them, but cannot make them true.
- The token lock and the trusted address list live in server memory. Restarting the bridge resets them.
- The F8 console port the client opens is not an official API and has no authentication of its own. Attaching to it can crash the game (see the README), so it is off by default (`devcon`: `off`). In `lazy` mode only one process holds it, and only on 127.0.0.1.
- The NUI debugger port (`nui_devtools`, 13172 by default) has no authentication either. While it is open, any
  program on the PC can read and drive the game UI. Close the game or restart it to close the port.
- Input tool results come from the player's game (the `seen` table, the NUI focus flag, page text). A modified client
  can report anything.
- OS input, when you allow it, takes over the real mouse and keyboard for the moment it runs. It does not work when
  the game runs as administrator and the MCP server does not.
- The `/` guard of `nui_type` only covers text that starts with `/`. A page that runs field text as a command in some
  other way is not covered.
- The background input paths were tested in a real game in front, behind other windows and minimized. The tools
  never changed the foreground window. OS input was tested live too: with the game in the background or minimized and
  no `bringToFront` nothing was sent, and no key stayed pressed after the tests. The refusal of Alt, the Windows keys
  and F4 was only seen as a refusal, since those keys cannot be named in a call.
- Player writes were run live on QBCore with qb-inventory only. Every Qbox, ESX and ox_core path has static and unit
  tests only.
- The world tools were run live on QBCore with qb-target, qb-menu and ox_lib. ox_target, a third-party qb-target
  entity with options and a minimized game were not tried with them.

## Supported versions

Only the latest version on the default branch gets fixes.

## Reporting a vulnerability

Please use GitHub private vulnerability reporting: open the repository, go to the Security tab and choose "Report a
vulnerability". If that is not available, open an issue that only says you have a security report, without details,
and wait for a private channel. Please do not post working exploits in public issues.
