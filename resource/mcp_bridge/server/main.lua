-- mcp_bridge server: loopback-only, token-protected HTTP API for fivem-dev-mcp.
-- DEV SERVERS ONLY. Anyone holding the token can run arbitrary Lua on the server.
--
-- Safe by default (all convars are read with GetConvar, so they never reach clients; set them with `set`):
--   mcp_bridge_token                 required: >= 32 chars, not a placeholder (else every request gets 503)
--   mcp_bridge_dev                   "true" enables the dev routes (exec, test, screenshot, command, player actions)
--   mcp_bridge_allow_os              "true" lifts the exec sandbox (io, os.execute, package, debug, file writes,
--                                    resource start/stop, HTTP, secret convars, unfiltered ExecuteCommand)
--   mcp_bridge_trust_linklocal       "true" treats link-local player endpoints as trusted
--   mcp_bridge_max_players           dev routes lock when more players are online (default 2)
--   mcp_bridge_allow_remote_players  "true" keeps dev routes open with untrusted players online
--   mcp_bridge_framework             auto (default), qbx, qb, esx, ox or none: picks the player/inventory adapter
-- ACEs: mcp_bridge.dev marks a player trusted, mcp_bridge.report only allows client reports.

local RES = GetCurrentResourceName()
local U = McpUtil

local MAX_BODY = 256 * 1024
-- Live: a clean restart makes about 28 events, a 2600-line flood lost 629 of a 2000-slot ring.
local RING_SIZE = 5000
local BODY_TIMEOUT_MS = 5000
local FAIL_LIMIT = 10          -- wrong tokens within FAIL_WINDOW_SEC start a lock
local FAIL_WINDOW_SEC = 60
local LOCK_SEC = 60            -- first lock; each further lock within LOCK_RESET_SEC doubles, up to LOCK_MAX_SEC
local LOCK_MAX_SEC = 900
local LOCK_RESET_SEC = 3600
local LOCAL_ADDRS_TTL_SEC = 15 * 60
local sanitizeClientPayload = U.sanitizeClientPayload

-- ---------------------------------------------------------------------------
-- Small helpers
-- ---------------------------------------------------------------------------

local function nowMs()
    return os.time() * 1000
end

local function stripColors(s)
    return (tostring(s):gsub('%^%d', ''))
end

local function splitLines(s)
    local out = {}
    s = tostring(s):gsub('\r', '')
    for line in (s .. '\n'):gmatch('([^\n]*)\n') do
        out[#out + 1] = line
    end
    while #out > 0 and out[#out] == '' do
        out[#out] = nil
    end
    return out
end

local function clamp(n, lo, hi, default)
    n = tonumber(n)
    if not n then return default end
    if n < lo then return lo end
    if n > hi then return hi end
    return n
end

-- Color codes count only at the start of the line ("2^3" inside a message is not a warning).
local function classify(raw)
    if raw:find('SCRIPT ERROR', 1, true) or raw:find('^%s*%^1') then
        return 'error'
    end
    local lower = raw:lower()
    if raw:find('^%s*%^3') or lower:find('warning', 1, true) then
        return 'warn'
    end
    return 'info'
end

local function guessResource(channel, text)
    local r = channel and (channel:match('^script:(.+)$') or channel:match('^resources:(.+)$'))
    if r then return r end
    return text:match('[Ss]tarted resource ([%w_%-%.%[%]]+)')
        or text:match('[Ss]topping resource ([%w_%-%.%[%]]+)')
        or text:match('[Ss]tarting resource ([%w_%-%.%[%]]+)')
end

-- ---------------------------------------------------------------------------
-- Event ring (monotonic seq starting at 1)
-- ---------------------------------------------------------------------------

local ring = {}      -- seq -> event
local nextSeq = 1

-- Random id of this start of the bridge. /ping reports it so the MCP server can tell that the bridge restarted (its
-- event ring then starts again at 1) and drop any proof it holds for the old run. Not a secret and not an auth value.
local bootId
do
    math.randomseed((os.time() * 1000 + (GetGameTimer and GetGameTimer() or 0)) % 2147483647)
    local t = {}
    for i = 1, 16 do t[i] = ('%x'):format(math.random(0, 15)) end
    bootId = table.concat(t)
end
local oldestSeq = 1

local function pushEvent(kind, channel, resource, level, text)
    local ev = {
        seq = nextSeq,
        ts = nowMs(),
        kind = kind,
        level = level or 'info',
        text = text,
    }
    if channel and channel ~= '' then ev.channel = channel end
    if resource and resource ~= '' then ev.resource = resource end
    ring[nextSeq] = ev
    nextSeq = nextSeq + 1
    while nextSeq - oldestSeq > RING_SIZE do
        ring[oldestSeq] = nil
        oldestSeq = oldestSeq + 1
    end
end

local function pushText(kind, channel, resource, text, forcedLevel)
    for _, line in ipairs(splitLines(text)) do
        local level = forcedLevel or classify(line)
        local clean = stripColors(line)
        pushEvent(kind, channel, resource or guessResource(channel, clean), level, clean)
    end
end

-- Active /command capture sinks.
local captures = {}

-- The listener must NEVER print (it would recurse).
RegisterConsoleListener(function(channel, message)
    pcall(function()
        channel = tostring(channel or '')
        message = tostring(message or '')
        pushText('console', channel, nil, message)
        if next(captures) ~= nil then
            for _, line in ipairs(splitLines(message)) do
                local clean = stripColors(line)
                for _, sink in pairs(captures) do
                    sink[#sink + 1] = clean
                end
            end
        end
    end)
end)

AddEventHandler('onResourceStarting', function(name)
    pushEvent('resource', 'resources', name, 'info', 'Starting resource ' .. tostring(name))
end)
AddEventHandler('onResourceStart', function(name)
    pushEvent('resource', 'resources', name, 'info', 'Started resource ' .. tostring(name))
end)
AddEventHandler('onResourceStop', function(name)
    pushEvent('resource', 'resources', name, 'info', 'Stopped resource ' .. tostring(name))
end)

-- ---------------------------------------------------------------------------
-- Players
-- ---------------------------------------------------------------------------

local function convarTrue(name)
    return GetConvar(name, 'false') == 'true'
end

-- X-MCP-Local-Addrs from the last authenticated request (the Node side lists its own interface addresses).
local localAddrs = {}
local localAddrsAt = 0

local function localAddrsKnown()
    return localAddrsAt > 0 and os.time() - localAddrsAt <= LOCAL_ADDRS_TTL_SEC
end

local function isTrustedPlayer(src)
    local ok, ep = pcall(GetPlayerEndpoint, tostring(src))
    local ip = ok and U.endpointIp(ep) or nil
    if ip then
        if U.isLoopbackIp(ip) then return true end
        if localAddrsKnown() and localAddrs[ip] then return true end
        if convarTrue('mcp_bridge_trust_linklocal') and ip:match('^169%.254%.%d+%.%d+$') then return true end
    end
    local okAce, allowed = pcall(IsPlayerAceAllowed, tostring(src), 'mcp_bridge.dev')
    return okAce and allowed == true
end

local function listPlayers()
    local out = {}
    for i = 0, GetNumPlayerIndices() - 1 do
        local id = tonumber(GetPlayerFromIndex(i))
        if id then
            out[#out + 1] = {
                id = id,
                name = U.cleanName(GetPlayerName(tostring(id)) or '?', 64),
                trusted = isTrustedPlayer(id),
            }
        end
    end
    return out
end

local function maxPlayers()
    return math.floor(tonumber(GetConvar('mcp_bridge_max_players', '2')) or 2)
end

-- { locked, reason, players, untrusted }
local function devLockState()
    local players = listPlayers()
    local untrusted = 0
    for _, p in ipairs(players) do
        if not p.trusted then untrusted = untrusted + 1 end
    end
    local locked, reason = U.devLockDecision({
        players = #players,
        untrusted = untrusted,
        maxPlayers = maxPlayers(),
        allowRemote = convarTrue('mcp_bridge_allow_remote_players'),
    })
    return { locked = locked, reason = reason, players = #players, untrusted = untrusted }
end

-- Returns playerId, or nil + errorCode + message.
local function resolvePlayer(requested)
    local players = listPlayers()
    local allowRemote = convarTrue('mcp_bridge_allow_remote_players')
    local candidates = {}
    for _, p in ipairs(players) do
        if allowRemote or p.trusted then candidates[#candidates + 1] = p end
    end
    if requested ~= nil then
        local want = tonumber(requested)
        if not want then
            return nil, 'bad_request', 'player must be a number'
        end
        for _, p in ipairs(players) do
            if p.id == want then
                if not (allowRemote or p.trusted) then
                    return nil, 'target_untrusted', 'player ' .. tostring(requested) .. ' is not a trusted local player'
                end
                return want
            end
        end
        return nil, 'player_not_found', 'player ' .. tostring(requested) .. ' is not online'
    end
    if #candidates == 1 and #players == 1 then
        return candidates[1].id
    end
    return nil, 'player_required', 'pass "player" (server id); online players: ' .. #players
end

-- ---------------------------------------------------------------------------
-- Request context + responses
-- ---------------------------------------------------------------------------

local STATUS_BY_ERROR = {
    forbidden = 403,
    bridge_disabled = 503,
    unauthorized = 401,
    not_found = 404,
    bad_request = 400,
    compile_error = 400,
    timeout = 504,
    player_required = 400,
    player_not_found = 404,
    resource_not_started = 409,
    screenshot_unavailable = 503,
    framework_unavailable = 503,
    not_supported = 501,
    player_not_loaded = 409,
    unknown_action = 400,
    internal = 500,
    too_many_failures = 429,
    dev_mode_off = 403,
    dev_locked = 423,
    target_untrusted = 403,
    command_refused = 400,
    input_busy = 409,
    rate_limited = 429,
    command_unknown = 400,
    world_busy = 409,
    limit_reached = 409,
    model_not_loaded = 422,
    too_far = 400,
    no_waypoint = 409,
    target_unavailable = 409,
}

local function newCtx(res)
    local ctx = { done = false, cancelled = false, cancelFns = {} }

    -- Always sends at most once.
    function ctx.reply(code, tbl)
        if ctx.done then return end
        ctx.done = true
        local ok, body = pcall(json.encode, tbl)
        if not ok then
            code = 500
            body = json.encode({ ok = false, error = 'internal', message = 'response not encodable: ' .. tostring(body) })
        end
        local headers = { ['Content-Type'] = 'application/json' }
        if type(tbl) == 'table' and type(tbl.retryAfterSec) == 'number' then
            headers['Retry-After'] = tostring(math.max(1, math.floor(tbl.retryAfterSec)))
        end
        pcall(res.writeHead, code, headers)
        pcall(res.send, body)
    end

    function ctx.ok(tbl)
        tbl.ok = true
        ctx.reply(200, tbl)
    end

    function ctx.fail(err, message, status, extra)
        local body = extra or {}
        body.ok = false
        body.error = err
        body.message = message
        ctx.reply(status or STATUS_BY_ERROR[err] or 400, body)
    end

    function ctx.onCancel(fn)
        ctx.cancelFns[#ctx.cancelFns + 1] = fn
    end

    function ctx.cancel()
        ctx.cancelled = true
        ctx.done = true
        for _, fn in ipairs(ctx.cancelFns) do
            pcall(fn)
        end
    end

    return ctx
end

-- ---------------------------------------------------------------------------
-- Security helpers
-- ---------------------------------------------------------------------------

local isLoopback = U.isLoopbackAddress
local constantTimeEq = U.constantTimeEq
local getHeader = U.getHeader

local function tokenState()
    return U.tokenState(GetConvar('mcp_bridge_token', ''))
end

local function isProxied(headers) return U.isProxied(headers) end
local function hostAllowed(headers) return U.hostAllowed(headers) end
local function browserRequest(headers) return U.browserRequest(headers) end

-- Wrong tokens: one global counter (every request looks like loopback). FAIL_LIMIT wrong tokens within
-- FAIL_WINDOW_SEC start a lock during which wrong tokens get 429 without being counted. A request with no token
-- header is refused but not counted (it guesses nothing), and the correct token is always accepted, so a local
-- program that sends junk cannot lock the developer out. Guessing stays out of reach because the token must be
-- 32+ random characters (see U.weakSecretReason).
local failures = {}
local lockUntil = 0
local lockCount, lastLockAt = 0, 0

local function lockRemaining()
    local now = os.time()
    if lockUntil > 0 and now >= lockUntil then
        lockUntil = 0
        print(('[%s] token lock ended'):format(RES))
    end
    if lockUntil > now then return lockUntil - now end
    return 0
end

local function noteFailure()
    local now = os.time()
    local kept = {}
    for _, t in ipairs(failures) do
        if now - t < FAIL_WINDOW_SEC then kept[#kept + 1] = t end
    end
    kept[#kept + 1] = now
    failures = kept
    if #failures >= FAIL_LIMIT then
        failures = {}
        if now - lastLockAt > LOCK_RESET_SEC then lockCount = 0 end
        lockCount = lockCount + 1
        lastLockAt = now
        local sec = math.floor(math.min(LOCK_SEC * 2 ^ (lockCount - 1), LOCK_MAX_SEC))
        lockUntil = now + sec
        print(('[%s] %d wrong tokens: wrong tokens get 429 for %ds (the correct token still works)'):format(RES, FAIL_LIMIT, sec))
    end
end

-- True when server.cfg says the server sits behind a proxy or relay.
local function proxySetup()
    for _, name in ipairs(U.PROXY_SETUP_CONVARS) do
        local v = GetConvar(name, '')
        if v ~= '' and v ~= 'false' and v ~= '0' then return true end
    end
    return false
end

-- Dev routes need mcp_bridge_dev=true and no active dev lock. Replies and returns false when refused.
-- needsTarget: the route will go on to resolvePlayer, which adds its own trusted-target check.
local function requireDev(ctx, needsTarget)
    if not convarTrue('mcp_bridge_dev') then
        ctx.fail('dev_mode_off', 'dev routes are off: set mcp_bridge_dev true in server.cfg')
        return false
    end
    local st = devLockState()
    if st.locked then
        ctx.fail('dev_locked', 'dev routes are locked while ' .. (st.reason == 'untrusted_player'
            and 'an untrusted player is online' or 'too many players are online'), nil, {
            lockReason = st.reason, players = st.players, untrustedPlayers = st.untrusted,
        })
        return false
    end
    return true
end

local function urlDecode(s)
    s = s:gsub('+', ' ')
    return (s:gsub('%%(%x%x)', function(h) return string.char(tonumber(h, 16)) end))
end

local function parsePath(raw)
    raw = tostring(raw or '/')
    local path, qs = raw:match('^([^?]*)%??(.*)$')
    path = path or '/'
    -- tolerate a leading /<resource> prefix
    local prefix = '/' .. RES
    if path:sub(1, #prefix) == prefix then
        path = path:sub(#prefix + 1)
    end
    if path == '' then path = '/' end
    if #path > 1 and path:sub(-1) == '/' then path = path:sub(1, -2) end
    local query = {}
    for pair in (qs or ''):gmatch('[^&]+') do
        local k, v = pair:match('^([^=]*)=?(.*)$')
        if k and k ~= '' then query[urlDecode(k)] = urlDecode(v or '') end
    end
    return path, query
end

-- ---------------------------------------------------------------------------
-- Client round-trips (exec/test go through the target player)
-- ---------------------------------------------------------------------------

local pending = {}   -- reqId -> { player = n, cb = fn, drop = fn }
local reqCounter = 0

-- Seeded from the clock, the game timer and a heap address, so ids cannot be predicted from the start time.
do
    local addr = tonumber(tostring({}):match('(%x+)$') or '0', 16) or 0
    math.randomseed(os.time() ~ (GetGameTimer() << 20) ~ math.floor(os.clock() * 1000000), addr)
end

-- Request ids carry 124 random bits: a player cannot guess the id of a pending request.
local function newReqId()
    reqCounter = reqCounter + 1
    local r = function() return math.random(0, 0x7fffffff) end
    return ('%d-%08x%08x%08x%08x'):format(reqCounter, r(), r(), r(), r())
end

-- cb(err, payload). err is 'timeout' on expiry. A player who leaves ends the request with player_not_found.
local function callClient(ctx, player, eventName, timeoutMs, cb, ...)
    local id = newReqId()
    local done = false
    -- Runs from a net event or a timer: an error here would leave the HTTP request unanswered.
    local function finish(err, payload)
        if done then return end
        done = true
        pending[id] = nil
        if err == 'player_dropped' then
            return ctx.fail('player_not_found', 'player ' .. tostring(player) .. ' left before answering')
        end
        local ok, e = pcall(cb, err, payload)
        if not ok then
            ctx.fail('internal', 'handling the client reply failed: ' .. tostring(e))
        end
    end
    pending[id] = {
        player = player,
        cb = function(payload) finish(nil, payload) end,
        drop = function() finish('player_dropped') end,
    }
    ctx.onCancel(function()
        done = true
        pending[id] = nil
    end)
    SetTimeout(timeoutMs, function() finish('timeout') end)
    TriggerClientEvent(eventName, player, id, ...)
end

-- Accepted only from the targeted player for a pending request id.
RegisterNetEvent('mcp_bridge:result', function(reqId, payload)
    local src = tonumber(source)
    local p = pending[reqId]
    if not p or p.player ~= src then return end
    pending[reqId] = nil
    p.cb(payload)
end)

-- Client reports are player-controlled. They are accepted only from a trusted player (the developer's own game,
-- see isTrustedPlayer) or players granted the 'mcp_bridge.report' ace. Quotas: per player per second, and one global
-- budget so a client cannot flush the ring.
local CLIENT_LINES_PER_SEC = 20
local CLIENT_LINES_PER_EVENT = 5
local CLIENT_LINE_MAX = 500
local GLOBAL_LINES_PER_WINDOW = 200
local GLOBAL_WINDOW_SEC = 60
local clientRate = {}
local globalRate = { start = 0, n = 0 }

-- /world state per player. Declared before playerDropped so a leaving player is cleaned up.
local worldBusy, targetHolds, spawnCount = {}, {}, {}

local function clientAllowed(src)
    if isTrustedPlayer(src) then return true end
    local okAce, allowed = pcall(IsPlayerAceAllowed, tostring(src), 'mcp_bridge.report')
    return okAce and allowed == true
end

RegisterNetEvent('mcp_bridge:clientEvent', function(payload)
    local src = tonumber(source)
    if not src or type(payload) ~= 'table' then return end
    if not clientAllowed(src) then return end
    local resource = payload.resource ~= nil and tostring(payload.resource) or nil
    if resource and (#resource > 100 or not resource:match('^[%w_%-%.]+$')) then resource = nil end
    local kind, lines, level
    if payload.kind == 'resource' then
        -- Built here, never taken from the client: a forged "Started resource x" must not reach the MCP.
        if not resource then return end
        local verb = payload.state == 'stop' and 'Stopped' or 'Started'
        kind, lines, level = 'resource', { 'client ' .. verb .. ' resource ' .. resource }, 'info'
    else
        kind = 'client_error'
        lines = splitLines(tostring(payload.text or ''):sub(1, 2000))
        while #lines > CLIENT_LINES_PER_EVENT do lines[#lines] = nil end
        for i, line in ipairs(lines) do lines[i] = line:sub(1, CLIENT_LINE_MAX) end
        level = payload.level
        if level ~= 'error' and level ~= 'warn' and level ~= 'info' then level = 'error' end
    end
    local sec = os.time()
    local r = clientRate[src]
    if not r or r.sec ~= sec then
        r = { sec = sec, n = 0 }
        clientRate[src] = r
    end
    if r.n + #lines > CLIENT_LINES_PER_SEC then return end
    if sec - globalRate.start >= GLOBAL_WINDOW_SEC then
        globalRate = { start = sec, n = 0 }
    end
    if globalRate.n + #lines > GLOBAL_LINES_PER_WINDOW then return end
    r.n = r.n + #lines
    globalRate.n = globalRate.n + #lines
    for _, line in ipairs(lines) do
        pushEvent(kind, 'client:' .. tostring(src), resource, level, stripColors(line):sub(1, CLIENT_LINE_MAX))
    end
end)

AddEventHandler('playerDropped', function()
    local src = tonumber(source) or -1
    clientRate[src] = nil
    worldBusy[src] = nil
    targetHolds[src] = nil
    spawnCount[src] = nil
    -- A new player can get the same server id: requests sent to the old one must not wait for an answer from them.
    local gone = {}
    for _, p in pairs(pending) do
        if p.player == src then gone[#gone + 1] = p end
    end
    for _, p in ipairs(gone) do p.drop() end
end)

-- ---------------------------------------------------------------------------
-- Handlers
-- ---------------------------------------------------------------------------

local H = { GET = {}, POST = {} }

H.GET['/ping'] = function(ctx)
    local st = devLockState()
    local security = {
        devMode = convarTrue('mcp_bridge_dev'),
        devLock = st.locked,
        players = st.players,
        untrustedPlayers = st.untrusted,
        maxPlayers = maxPlayers(),
        osAccess = convarTrue('mcp_bridge_allow_os'),
        execLimits = U.EXEC_LIMITS,
        trustLinkLocal = convarTrue('mcp_bridge_trust_linklocal'),
        allowRemotePlayers = convarTrue('mcp_bridge_allow_remote_players'),
        localAddrsKnown = localAddrsKnown(),
        inputLimits = U.INPUT_LIMITS,
        worldLimits = U.WORLD_LIMITS,
    }
    if st.locked then security.lockReason = st.reason end
    ctx.ok({
        bridge = 'mcp_bridge', version = 2, serverTime = nowMs(), players = listPlayers(), security = security,
        features = { 'input', 'player', 'world', 'canary', 'bootid', 'flushmark' },
        bootId = bootId, eventSeq = nextSeq,
        framework = McpFramework.detect(),
    })
end

H.GET['/resources'] = function(ctx)
    local list = {}
    for i = 0, GetNumResources() - 1 do
        local name = GetResourceByFindIndex(i)
        if name then
            list[#list + 1] = { name = name, state = GetResourceState(name), path = GetResourcePath(name) }
        end
    end
    ctx.ok({ resources = list })
end

H.GET['/events'] = function(ctx, _, query)
    local limit = math.floor(clamp(query.limit, 1, 2000, 500))
    local since = math.floor(clamp(query.since, 0, 2 ^ 52, 0))
    local events = {}
    local dropped = 0
    if since == 0 then
        local first = math.max(oldestSeq, nextSeq - limit)
        for s = first, nextSeq - 1 do
            events[#events + 1] = ring[s]
        end
    else
        if oldestSeq > since then dropped = oldestSeq - since end
        local first = math.max(since, oldestSeq)
        local last = math.min(nextSeq - 1, first + limit - 1)
        for s = first, last do
            events[#events + 1] = ring[s]
        end
    end
    local nextOut
    if #events > 0 then
        nextOut = events[#events].seq + 1
    else
        nextOut = since > 0 and since or nextSeq
    end
    ctx.ok({ events = events, next = nextOut, dropped = dropped })
end

-- exec ----------------------------------------------------------------------

local function toMs(x)
    return math.floor(tonumber(x) or 0)
end

local function recordExec(side, ok, code, ms)
    local snippet = tostring(code):gsub('%s+', ' '):sub(1, 80)
    pushEvent('exec', 'mcp_bridge', RES, ok and 'info' or 'error',
        ('exec %s %s (%dms): %s'):format(side, ok and 'ok' or 'failed', toMs(ms), snippet))
end

-- Client payloads must already be sanitized (U.sanitizeClientPayload); side=client replies are marked untrusted.
local function finishExec(ctx, side, player, payload, code)
    local untrusted = side == 'client' or nil
    if payload.ok then
        recordExec(side, true, code, payload.durationMs)
        ctx.ok({
            side = side,
            player = player,
            results = type(payload.results) == 'table' and payload.results or {},
            prints = type(payload.prints) == 'table' and payload.prints or {},
            durationMs = toMs(payload.durationMs),
            untrusted = untrusted,
        })
        return
    end
    recordExec(side, false, code, payload.durationMs)
    local err = payload.error or 'lua_error'
    local status = err == 'compile_error' and 400 or 200
    ctx.fail(err, payload.message, status,
        { traceback = payload.traceback, prints = payload.prints, side = side, untrusted = untrusted })
end

H.POST['/exec'] = function(ctx, body)
    if not requireDev(ctx, true) then return end
    local side = body.side
    if side ~= 'server' and side ~= 'client' then
        return ctx.fail('bad_request', 'side must be "server" or "client"')
    end
    if type(body.code) ~= 'string' or body.code == '' then
        return ctx.fail('bad_request', 'code must be a non-empty string')
    end
    local timeoutMs = math.floor(clamp(body.timeoutMs, 100, 30000, 5000))
    local code = body.code

    if side == 'server' then
        local settled = false
        SetTimeout(timeoutMs, function()
            if settled then return end
            settled = true
            recordExec('server', false, code, timeoutMs)
            ctx.fail('timeout', 'server exec exceeded ' .. timeoutMs .. 'ms (chunk may still be running)')
        end)
        -- The chunk itself is stopped at timeoutMs too (count hook in U.runChunk), so a busy loop cannot hang the server.
        U.runChunk(code, { allowOs = convarTrue('mcp_bridge_allow_os'), timeoutMs = timeoutMs }, function(payload)
            if settled then return end
            settled = true
            finishExec(ctx, 'server', nil, payload, code)
        end)
        return
    end

    local player, err, msg = resolvePlayer(body.player)
    if not player then return ctx.fail(err, msg) end
    callClient(ctx, player, 'mcp_bridge:exec', timeoutMs, function(e, payload)
        if e == 'timeout' then
            recordExec('client', false, code, timeoutMs)
            return ctx.fail('timeout', 'client ' .. player .. ' did not answer within ' .. timeoutMs .. 'ms')
        end
        if type(payload) ~= 'table' then
            return ctx.fail('internal', 'malformed client reply')
        end
        finishExec(ctx, 'client', player, sanitizeClientPayload('exec', payload), code)
    end, code, timeoutMs)
end

-- test ----------------------------------------------------------------------

local function validResourceName(name)
    return type(name) == 'string' and name ~= '' and #name <= 100 and name:match('^[%w_%-%.%[%]]+$') ~= nil
end

H.POST['/test'] = function(ctx, body)
    if not requireDev(ctx, true) then return end
    local resource = body.resource
    if not validResourceName(resource) then
        return ctx.fail('bad_request', 'resource must be a valid resource name')
    end
    local side = body.side
    if side ~= 'server' and side ~= 'client' and side ~= 'both' then
        return ctx.fail('bad_request', 'side must be "server", "client" or "both"')
    end
    local timeoutMs = math.floor(clamp(body.timeoutMs, 100, 60000, 15000))
    if GetResourceState(resource) ~= 'started' then
        return ctx.fail('resource_not_started', 'resource ' .. resource .. ' is not started')
    end

    local player
    if side ~= 'server' then
        local err, msg
        player, err, msg = resolvePlayer(body.player)
        if not player then return ctx.fail(err, msg) end
    end

    local all = {}
    local clientReported = false

    -- sideName is 'server' or 'client'; results from a client are already sanitized, and every result is capped here
    -- again. 'source' says who produced the verdict.
    local function addResults(sideName, list)
        if type(list) ~= 'table' then return end
        for _, r in ipairs(list) do
            if #all >= 500 then break end
            if type(r) ~= 'table' then r = { name = tostring(r), pass = false, error = 'malformed test result' } end
            local entry = {
                name = tostring(r.name):sub(1, 200),
                side = sideName,
                source = sideName,
                pass = r.pass == true,
                ms = tonumber(r.ms) or 0,
            }
            if r.error ~= nil then entry.error = tostring(r.error):sub(1, 1000) end
            all[#all + 1] = entry
        end
    end

    local function finalize()
        local passed, failed = 0, 0
        for _, r in ipairs(all) do
            if r.pass then passed = passed + 1 else failed = failed + 1 end
        end
        local status = 'PASS'
        if failed > 0 then
            status = 'FAIL'
        elseif #all == 0 then
            status = 'NO_TESTS'
        end
        pushEvent('test', 'mcp_bridge', resource, status == 'FAIL' and 'error' or 'info',
            ('test %s: %s (%d passed, %d failed)'):format(resource, status, passed, failed))
        ctx.ok({
            resource = resource, status = status, passed = passed, failed = failed, results = all,
            clientReported = clientReported,
        })
    end

    local function runClient()
        callClient(ctx, player, 'mcp_bridge:test', timeoutMs, function(e, payload)
            if e == 'timeout' then
                return ctx.fail('timeout', 'client ' .. player .. ' did not answer within ' .. timeoutMs .. 'ms')
            end
            payload = sanitizeClientPayload('test', payload)
            clientReported = true
            if payload.ok == false and payload.error == 'resource_not_started' then
                return ctx.fail('resource_not_started', 'resource ' .. resource .. ' is not started on the client')
            end
            if payload.ok then
                addResults('client', payload.results)
            elseif payload.message and payload.message ~= '' then
                all[#all + 1] = {
                    name = '(client runner)', side = 'client', source = 'client', pass = false, ms = 0,
                    error = payload.message,
                }
            end
            finalize()
        end, resource)
    end

    local function runServer(after)
        local settled = false
        SetTimeout(timeoutMs, function()
            if settled then return end
            settled = true
            ctx.fail('timeout', 'server tests exceeded ' .. timeoutMs .. 'ms')
        end)
        CreateThread(function()
            local results, reason = U.collectTests(resource)
            if settled then return end
            settled = true
            if results then
                addResults('server', results)
            elseif reason ~= 'no_tests' then
                all[#all + 1] = {
                    name = '(server runner)', side = 'server', source = 'server', pass = false, ms = 0,
                    error = tostring(reason):sub(1, 1000),
                }
            end
            after()
        end)
    end

    if side == 'server' then
        runServer(finalize)
    elseif side == 'client' then
        runClient()
    else
        runServer(runClient)
    end
end

-- screenshot ----------------------------------------------------------------

H.POST['/screenshot'] = function(ctx, body)
    if not requireDev(ctx, true) then return end
    if GetResourceState('screenshot-basic') ~= 'started' then
        return ctx.fail('screenshot_unavailable', 'screenshot-basic is not started')
    end
    local player, err, msg = resolvePlayer(body.player)
    if not player then return ctx.fail(err, msg) end
    local quality = clamp(body.quality, 0, 1, 0.7)
    local settled = false
    SetTimeout(15000, function()
        if settled then return end
        settled = true
        ctx.fail('timeout', 'screenshot not received within 15s')
    end)
    local ok, e = pcall(function()
        exports['screenshot-basic']:requestClientScreenshot(player, { encoding = 'jpg', quality = quality }, function(cbErr, data)
            if settled then return end
            settled = true
            if cbErr or type(data) ~= 'string' then
                return ctx.fail('internal', 'screenshot failed: ' .. tostring(cbErr or 'no data'))
            end
            local b64 = data:gsub('^data:[^,]*,', '')
            ctx.ok({ player = player, mimeType = 'image/jpeg', base64 = b64 })
        end)
    end)
    if not ok and not settled then
        settled = true
        ctx.fail('internal', 'screenshot call failed: ' .. tostring(e))
    end
end

-- player --------------------------------------------------------------------
-- One route for every framework (qbx, qb, esx, ox, none). The adapters live in server/frameworks/.
-- Order of checks: action, dev gate, player, framework, arguments, handle, support, call.

local F = McpFramework

local PLAYER_OPS = {
    get = true, setJob = true, setGang = true, addMoney = true,
    removeMoney = true, addItem = true, removeItem = true,
}
local CATALOG_OPS = { items = true, jobs = true }

local function errText(e)
    return U.cleanName(tostring(e), 300)
end

-- true/false when the framework or inventory can tell, true when nobody can (the call then decides).
local function itemKnown(adapter, inv, name)
    if inv and inv.exists then
        local ok, r = pcall(inv.exists, name)
        if ok and r ~= nil then return r end
    end
    if adapter and adapter.itemExists then
        local ok, r = pcall(adapter.itemExists, name)
        if ok and r ~= nil then return r end
    end
    return true
end

local function buildView(src, fw, adapter, inv, h)
    local base = F.baseView(src)
    local warnings = {}
    local function warn(m)
        if #warnings < 10 then warnings[#warnings + 1] = U.cleanName(m, 100) end
    end
    local view = {
        source = src,
        framework = fw.name,
        inventory = fw.inventory,
        loaded = h ~= nil,
        accountName = base.accountName,
        name = base.accountName,
        ids = base.ids,
        coords = base.coords,
    }
    if h ~= nil then
        local part = adapter.view(src, h, warn)
        if type(part) == 'table' then
            if part.name and part.name ~= '' and part.name ~= ' ' then view.name = part.name end
            if part.charId then view.ids.charId = part.charId end
            if part.stateId then view.ids.stateId = part.stateId end
            view.job, view.gang, view.accounts, view.status = part.job, part.gang, part.accounts, part.status
        end
        if inv then
            local okI, list = pcall(inv.list, src, h)
            if okI and type(list) == 'table' then
                view.items, view.itemsTruncated = F.finishItems(list)
            else
                warn('inventory unavailable')
            end
        end
    end
    if #warnings > 0 then view.warnings = warnings end
    return view
end

H.POST['/player'] = function(ctx, body)
    -- 1. action
    local action = body.action
    if type(action) ~= 'string' then
        return ctx.fail('bad_request', 'action must be a string')
    end
    if not PLAYER_OPS[action] and not CATALOG_OPS[action] then
        return ctx.fail('unknown_action', 'unknown action: ' .. U.cleanName(action, 40))
    end

    -- 2. dev gate and target player (items and jobs stay ungated)
    local src
    if PLAYER_OPS[action] then
        if not requireDev(ctx, true) then return end
        local err, msg
        src, err, msg = resolvePlayer(body.player)
        if not src then return ctx.fail(err, msg) end
    end

    -- 3. framework
    local fw = F.detect()
    local adapter = F.adapter(fw.name)
    local inv = fw.inventory and F.inventoryAdapter(fw.inventory) or nil
    local frameworkUp = fw.ready and adapter ~= nil
    local isItemWrite = action == 'addItem' or action == 'removeItem'
    local usable
    if action == 'get' then
        usable = frameworkUp
    elseif action == 'items' then
        usable = (inv ~= nil and inv.catalog ~= nil) or (frameworkUp and fw.name ~= 'none')
    else
        -- Every write (item writes included) and jobs need a real framework. "none" answers framework_unavailable.
        usable = frameworkUp and fw.name ~= 'none'
    end
    if not usable then
        return ctx.fail('framework_unavailable', ('no ready framework for %s (detected %s)'):format(action, fw.name))
    end

    -- 4. arguments
    local args = {}
    local verr
    if action == 'setJob' or action == 'setGang' then
        local key = action == 'setJob' and 'job' or 'gang'
        if not F.validJob(body[key]) then
            return ctx.fail('bad_request', key .. ' must match [A-Za-z0-9_-]{1,64}')
        end
        args.name = body[key]
        args.grade, verr = F.validGrade(body.grade)
        if not args.grade then return ctx.fail('bad_request', verr) end
        if body.onDuty ~= nil then
            if action ~= 'setJob' or type(body.onDuty) ~= 'boolean' then
                return ctx.fail('bad_request', 'onDuty must be true or false, and only with setJob')
            end
            args.onDuty = body.onDuty
        end
    elseif action == 'addMoney' or action == 'removeMoney' then
        if not F.validMoneyType(body.moneyType) then
            return ctx.fail('bad_request', 'moneyType must match [A-Za-z0-9_]{1,32}')
        end
        args.moneyType = body.moneyType
        args.amount, verr = F.validAmount(body.amount)
        if not args.amount then return ctx.fail('bad_request', verr) end
        args.reason, verr = F.validReason(body.reason)
        if not args.reason then return ctx.fail('bad_request', verr) end
    elseif isItemWrite then
        if not F.validItem(body.item) then
            return ctx.fail('bad_request', 'item must match [A-Za-z0-9_.-]{1,64}')
        end
        args.item = body.item
        args.amount, verr = F.validCount(body.amount)
        if not args.amount then return ctx.fail('bad_request', verr) end
        args.reason, verr = F.validReason(body.reason)
        if not args.reason then return ctx.fail('bad_request', verr) end
        if action == 'addItem' then
            args.metadata, verr = F.validMetadata(body.metadata)
            if verr then return ctx.fail('bad_request', verr) end
        end
    elseif CATALOG_OPS[action] then
        args.query, verr = F.validQuery(body.query)
        if verr then return ctx.fail('bad_request', verr) end
        args.limit, verr = F.validLimit(body.limit)
        if not args.limit then return ctx.fail('bad_request', verr) end
    end

    -- 5. handle (get never errors on an unloaded character)
    local h
    if PLAYER_OPS[action] then
        local okH, res = pcall(adapter.handle, src)
        if not okH then return ctx.fail('lua_error', errText(res), 200) end
        h = res
        if h == nil and action ~= 'get' then
            return ctx.fail('player_not_loaded', 'player ' .. src .. ' has no loaded character')
        end
    end

    -- 6. support
    local function unsupported(detail)
        local what = fw.name .. (fw.inventory and ('/' .. fw.inventory) or '')
        return ctx.fail('not_supported', ('%s does not support %s'):format(what, detail or action))
    end
    if action == 'setJob' and not adapter.setJob then return unsupported() end
    if action == 'setJob' and args.onDuty ~= nil and not adapter.jobDuty then return unsupported('setJob with onDuty') end
    if action == 'setGang' and not adapter.setGang then return unsupported() end
    if action == 'addMoney' or action == 'removeMoney' then
        if not adapter.money then return unsupported() end
        if adapter.moneySupported and not adapter.moneySupported(args.moneyType) then return unsupported() end
    end
    if isItemWrite and not (inv and inv.add and inv.remove) then return unsupported() end
    if action == 'items' and not ((inv and inv.catalog) or adapter.items) then return unsupported() end
    if action == 'jobs' and not adapter.jobs then return unsupported() end

    -- 7. the call
    local ok, result = pcall(function()
        if action == 'get' then
            return buildView(src, fw, adapter, inv, h)
        elseif action == 'setJob' or action == 'setGang' then
            local fn = action == 'setJob' and adapter.setJob or adapter.setGang
            local success, reason = fn(src, h, args.name, args.grade, args.onDuty)
            return { success = success and true or false, reason = reason }
        elseif action == 'addMoney' or action == 'removeMoney' then
            local accounts = adapter.accounts(src, h)
            local have = type(accounts) == 'table' and accounts[args.moneyType] or nil
            if have == nil then return { success = false, reason = 'invalid_account' } end
            local mode = action == 'addMoney' and 'add' or 'remove'
            if mode == 'remove' and have < args.amount then return { success = false, reason = 'not_enough' } end
            local success, reason = adapter.money(src, h, mode, args.moneyType, args.amount, args.reason)
            if not success and reason == 'not_supported' then return { notSupported = true } end
            return { success = success and true or false, reason = reason }
        elseif isItemWrite then
            if not itemKnown(adapter, inv, args.item) then return { success = false, reason = 'invalid_item' } end
            local success, reason
            if action == 'addItem' then
                success, reason = inv.add(src, h, args.item, args.amount, args.metadata, args.reason)
            else
                success, reason = inv.remove(src, h, args.item, args.amount, args.reason)
            end
            return { success = success and true or false, reason = reason }
        elseif action == 'items' then
            local map = inv and inv.catalog and inv.catalog() or nil
            if map == nil and adapter.items then map = adapter.items() end
            return F.catalogItems(map, args.query, args.limit)
        else -- jobs
            return F.jobList(adapter.jobs(), args.query, args.limit)
        end
    end)

    if not ok then
        return ctx.fail('lua_error', errText(result), 200)
    end
    if type(result) == 'table' and result.notSupported then return unsupported() end
    ctx.ok({
        action = action,
        framework = fw.name,
        inventory = fw.inventory,
        data = U.toSafe(result),
    })
end

-- command -------------------------------------------------------------------

-- Last line of defence for console commands: U.guardCommand tokenizes like the console (';' and newlines split
-- commands, double quotes are stripped, verbs are lowercased) and refuses config/ACL/secret/lifecycle commands.
local function guardBridgeCommand(command)
    return U.guardCommand(command, RES)
end

H.POST['/command'] = function(ctx, body)
    if not requireDev(ctx, false) then return end
    local command = body.command
    if type(command) ~= 'string' or command:match('^%s*$') then
        return ctx.fail('bad_request', 'command must be a non-empty string')
    end
    if guardBridgeCommand(command) then
        return ctx.fail('command_refused', 'command refused: config, ACL, secret and bridge lifecycle commands are blocked')
    end
    local captureMs = math.floor(clamp(body.captureMs, 0, 5000, 500))
    local sink = {}
    local sinkId = newReqId()
    captures[sinkId] = sink
    ctx.onCancel(function() captures[sinkId] = nil end)
    local ok, e = pcall(ExecuteCommand, command)
    if not ok then
        captures[sinkId] = nil
        return ctx.fail('internal', 'ExecuteCommand failed: ' .. tostring(e))
    end
    SetTimeout(captureMs, function()
        captures[sinkId] = nil
        ctx.ok({ output = sink })
    end)
end

-- flush mark -----------------------------------------------------------------
-- The server JS flush barrier of restart_and_verify (see src/flushMark.ts). Node writes its unhandled promise rejections
-- to STDERR, which reaches fxserver.log up to 5 s late. The MCP server asks for one mark: a fixed line printed to stdout here
-- and a fixed line written to the node STDERR stream by server/flush.js. When both are in the log, the STDERR lines written
-- before the mark are in it too. Only a 16 character lower case hex nonce comes from the caller, the text is fixed. Token and
-- dev gate checks run first, and the route is rate limited. Without server/flush.js running, stderr is false in the reply.

local FLUSH_WINDOW_S = 60
local FLUSH_MAX_PER_WINDOW = 12
local flushStamps = {}
local FLUSH_NONCE_PATTERN = '^' .. ('[0-9a-f]'):rep(16) .. '$'

H.POST['/flushmark'] = function(ctx, body)
    if not requireDev(ctx, false) then return end
    local nonce = body.nonce
    if type(nonce) ~= 'string' or not nonce:match(FLUSH_NONCE_PATTERN) then
        return ctx.fail('bad_request', 'nonce must be 16 lower case hex characters')
    end
    local now = os.time()
    local kept = {}
    for _, t in ipairs(flushStamps) do
        if now - t < FLUSH_WINDOW_S then kept[#kept + 1] = t end
    end
    flushStamps = kept
    if #flushStamps >= FLUSH_MAX_PER_WINDOW then
        return ctx.fail('rate_limited', 'flush marks are limited to ' .. FLUSH_MAX_PER_WINDOW .. ' per minute', nil,
            { retryAfterSec = math.max(1, FLUSH_WINDOW_S - (now - flushStamps[1])) })
    end
    flushStamps[#flushStamps + 1] = now
    print(('MCP-FLUSH %s stdout (printed by the MCP server flush check, not a real log line)'):format(nonce))
    local ok, wrote = pcall(function() return exports[RES]:flushMark(nonce) end)
    ctx.ok({ printed = 1, stderr = ok and wrote == true })
end

-- canary --------------------------------------------------------------------
-- The MCP server proves that the console channel carries warnings and errors by asking for a few fixed lines and
-- looking for them in the event ring and in fxserver.log. The route prints nothing else: the text is fixed, only the
-- 16 hex characters of the nonce come from the caller. Token and dev gate checks run before it, and it is rate limited.

-- Every MCP session sends one canary at its first restart. The limit is a rolling hour, so a busy day of short
-- sessions refills by itself and needs no bridge restart.
local CANARY_MIN_GAP_S = 10
local CANARY_WINDOW_S = 3600
local CANARY_MAX_PER_WINDOW = 30
local canaryLast = 0
local canaryStamps = {}

H.POST['/canary'] = function(ctx, body)
    if not requireDev(ctx, false) then return end
    local nonce = body.nonce
    if type(nonce) ~= 'string' or not nonce:match('^%x%x%x%x%x%x%x%x%x%x%x%x%x%x%x%x$') then
        return ctx.fail('bad_request', 'nonce must be 16 hex characters')
    end
    nonce = nonce:lower()
    local now = os.time()
    local kept = {}
    for _, t in ipairs(canaryStamps) do
        if now - t < CANARY_WINDOW_S then kept[#kept + 1] = t end
    end
    canaryStamps = kept
    if #canaryStamps >= CANARY_MAX_PER_WINDOW then
        return ctx.fail('rate_limited', 'canary limit of ' .. CANARY_MAX_PER_WINDOW .. ' per hour reached', nil,
            { retryAfterSec = math.max(1, CANARY_WINDOW_S - (now - canaryStamps[1])) })
    end
    if canaryLast ~= 0 and now - canaryLast < CANARY_MIN_GAP_S then
        return ctx.fail('rate_limited', 'canary lines are printed at most once per ' .. CANARY_MIN_GAP_S .. ' seconds', nil,
            { retryAfterSec = CANARY_MIN_GAP_S - (now - canaryLast) })
    end
    canaryLast = now
    canaryStamps[#canaryStamps + 1] = now
    local note = ' (printed by the MCP server canary check, not a real %s)'
    print(('^3Warning: MCP-CANARY %s warn-1' .. note):format(nonce, 'warning'))
    print(('^3Warning: MCP-CANARY %s warn-2' .. note):format(nonce, 'warning'))
    print(('^1SCRIPT ERROR: @%s/canary.lua:1: MCP-CANARY %s error-1' .. note):format(RES, nonce, 'error'))
    print(('^1SCRIPT ERROR: @%s/canary.lua:2: MCP-CANARY %s error-2' .. note):format(RES, nonce, 'error'))
    ctx.ok({ printed = 4 })
end

-- input ---------------------------------------------------------------------

local inputBusy = {}
local inputWindow = { sec = 0, n = 0 }

H.POST['/input'] = function(ctx, body)
    if not requireDev(ctx, true) then return end
    local player, err, msg = resolvePlayer(body.player)
    if not player then return ctx.fail(err, msg) end
    local spec, vmsg = U.validateInputSpec(body)
    if not spec then return ctx.fail('bad_request', vmsg) end
    if spec.kind == 'command' and (guardBridgeCommand(spec.command) or U.guardClientCommand(spec.command)) then
        return ctx.fail('command_refused', 'command refused: this client command is not allowed through /input')
    end
    -- A request whose ctx is done (reply, timeout, player drop, cancel) no longer counts as running.
    if inputBusy[player] and not inputBusy[player].done then
        return ctx.fail('input_busy', 'player ' .. player .. ' already has an input request running')
    end
    local now = os.time()
    if inputWindow.sec ~= now then inputWindow.sec = now; inputWindow.n = 0 end
    inputWindow.n = inputWindow.n + 1
    if inputWindow.n > U.INPUT_LIMITS.perSecond then
        return ctx.fail('rate_limited', 'more than ' .. U.INPUT_LIMITS.perSecond .. ' input requests per second', nil, { retryAfterSec = 1 })
    end
    local what = spec.kind == 'control' and table.concat(spec.controls, ',') or (spec.command or '-')
    pushEvent('input', 'mcp_bridge', RES, 'info',
        ('input %s %s %dms player %d'):format(spec.kind, what, spec.holdMs or 0, player))
    inputBusy[player] = ctx
    -- Cleared on reply, timeout and ctx cancel here, and by ctx.done when the player drops.
    local function release() if inputBusy[player] == ctx then inputBusy[player] = nil end end
    ctx.onCancel(release)
    callClient(ctx, player, 'mcp_bridge:input', (spec.holdMs or 0) + 3000, function(e, payload)
        release()
        if e == 'timeout' then
            return ctx.fail('timeout', 'client ' .. player .. ' did not answer within ' .. ((spec.holdMs or 0) + 3000) .. 'ms')
        end
        if type(payload) ~= 'table' then
            return ctx.fail('internal', 'malformed client reply')
        end
        local p = U.sanitizeClientPayload('input', payload)
        if p.ok then
            return ctx.ok({
                player = player, untrusted = true, kind = p.kind, frames = p.frames, durationMs = p.durationMs,
                seen = p.seen, registered = p.registered, releaseRegistered = p.releaseRegistered,
                nuiFocused = p.nuiFocused, nuiFocusedAfter = p.nuiFocusedAfter, pauseMenu = p.pauseMenu,
                screen = p.screen,
            })
        end
        ctx.fail(p.error, p.message, p.error == 'lua_error' and 200 or nil, { untrusted = true })
    end, spec)
end

-- world ---------------------------------------------------------------------
-- Teleport, camera aim, entity list and spawn, target menu hold. One request per player at a time, 5 per second.

local worldWindow = { sec = 0, n = 0 }
local WORLD_TIMEOUT = {
    teleport = 30000, waypoint = 3000, look = 4000, list = 4000, spawn = 8000, delete = 4000,
    targetRelease = 3000, probe = 3000,
}

-- Decides how a teleport runs. The server's own /tp and /tpm are used only when this QBCore server has them and the
-- player may run them. Returns 'command', or 'native' plus the reason. The tool never grants an ace.
local function teleportMethod(player, spec)
    local name = spec.mode == 'waypoint' and 'tpm' or 'tp'
    if GetResourceState('qb-core') ~= 'started' or GetResourceState('qbx_core') == 'started' then
        return 'native', 'no_qb_core'
    end
    local registered = false
    local okC, list = pcall(GetRegisteredCommands)
    if okC and type(list) == 'table' then
        for _, c in ipairs(list) do
            if type(c) == 'table' and c.name == name and c.resource == 'qb-core' then registered = true; break end
        end
    end
    if not registered then return 'native', 'not_registered' end
    local okA, allowed = pcall(IsPlayerAceAllowed, tostring(player), 'command.' .. name)
    if not (okA and allowed) then return 'native', 'no_ace' end
    if spec.mode == 'coords' then
        if spec.z == nil or spec.ground then return 'native', 'needs_ground' end
        if spec.x == 0 or spec.y == 0 or spec.z == 0 then return 'native', 'zero_axis' end
    end
    return 'command'
end

H.POST['/world'] = function(ctx, body)
    if not requireDev(ctx, true) then return end
    local player, err, msg = resolvePlayer(body.player)
    if not player then return ctx.fail(err, msg) end
    local spec, vmsg = U.validateWorldSpec(body)
    if not spec then return ctx.fail('bad_request', vmsg) end
    -- A client never chooses these: they are set here.
    spec.method, spec.holdId = nil, nil
    local action = spec.action

    if action == 'targetRelease' then
        spec.holdId = targetHolds[player]
        if not spec.holdId then
            return ctx.ok({ player = player, untrusted = true, action = action, data = { released = false } })
        end
    elseif worldBusy[player] and not worldBusy[player].done then
        return ctx.fail('world_busy', 'player ' .. player .. ' already has a world request running')
    end
    local now = os.time()
    if worldWindow.sec ~= now then worldWindow.sec = now; worldWindow.n = 0 end
    worldWindow.n = worldWindow.n + 1
    if worldWindow.n > U.WORLD_LIMITS.perSecond then
        return ctx.fail('rate_limited', 'more than ' .. U.WORLD_LIMITS.perSecond .. ' world requests per second', nil, { retryAfterSec = 1 })
    end

    local skipped
    if action == 'spawn' and (spawnCount[player] or 0) >= U.WORLD_LIMITS.maxAlive then
        return ctx.fail('limit_reached', 'already ' .. U.WORLD_LIMITS.maxAlive .. ' spawned entities alive: delete some first')
    elseif action == 'teleport' then
        spec.method, skipped = teleportMethod(player, spec)
        if spec.method == 'native' and spec.prefer == 'command' then
            return ctx.fail('command_unknown', 'the server command cannot be used (' .. tostring(skipped) .. ')')
        end
        if spec.prefer == 'native' then spec.method, skipped = 'native', 'forced' end
    elseif action == 'targetOpen' then
        spec.holdId = newReqId()
    end

    local timeout = WORLD_TIMEOUT[action]
    if action == 'targetOpen' then timeout = spec.waitMs + 4000 end
    pushEvent('world', 'mcp_bridge', RES, 'info', ('world %s player %d'):format(action, player))
    if action ~= 'targetRelease' then
        worldBusy[player] = ctx
        ctx.onCancel(function() if worldBusy[player] == ctx then worldBusy[player] = nil end end)
    end
    if action == 'targetOpen' then targetHolds[player] = spec.holdId end

    callClient(ctx, player, 'mcp_bridge:world', timeout, function(e, payload)
        if worldBusy[player] == ctx then worldBusy[player] = nil end
        if e == 'timeout' then
            -- targetHolds stays set on a targetOpen timeout on purpose: the slow client may still hold the key, and the
            -- MCP sends targetRelease right after any targetOpen, which needs the hold id to reach the client.
            return ctx.fail('timeout', 'client ' .. player .. ' did not answer within ' .. timeout .. 'ms')
        end
        if type(payload) ~= 'table' then return ctx.fail('internal', 'malformed client reply') end
        local p = U.sanitizeClientPayload('world', payload)
        if p.alive then spawnCount[player] = p.alive end
        if action == 'targetRelease' or (action == 'targetOpen' and not p.ok) then targetHolds[player] = nil end
        if not p.ok then
            return ctx.fail(p.error, p.message, p.error == 'lua_error' and 200 or nil, { untrusted = true })
        end
        p.ok = nil
        if action == 'teleport' and p.teleport then
            if skipped then p.teleport.commandSkipped = skipped end
            -- Independent check from the server's view of the player (OneSync). It can lag a few hundred ms.
            local okE, c = pcall(function() return GetEntityCoords(GetPlayerPed(player)) end)
            if okE and c and (c.x ~= 0.0 or c.y ~= 0.0 or c.z ~= 0.0) then
                p.teleport.serverCoords = { x = math.floor(c.x * 1000 + 0.5) / 1000, y = math.floor(c.y * 1000 + 0.5) / 1000, z = math.floor(c.z * 1000 + 0.5) / 1000 }
            end
        end
        ctx.ok({ player = player, untrusted = true, action = action, data = p })
    end, spec)
end

-- ---------------------------------------------------------------------------
-- HTTP entry point
-- ---------------------------------------------------------------------------

SetHttpHandler(function(req, res)
    local ctx = newCtx(res)
    pcall(req.setCancelHandler, function() ctx.cancel() end)

    local ok, err = pcall(function()
        local headers = req.headers
        -- a. loopback peer only
        if not isLoopback(req.address) then
            return ctx.fail('forbidden', 'loopback only', nil, { reason = 'loopback' })
        end
        -- b. a reverse proxy in front of the bridge makes every peer look like loopback
        if isProxied(headers) then
            return ctx.fail('forbidden', 'proxied requests are refused', nil, { reason = 'proxy' })
        end
        if proxySetup() then
            return ctx.fail('bridge_disabled', 'server.cfg sets up a proxy or relay (sv_proxyIPRanges, ' ..
                'sv_forceIndirectListing or a listing override): remove mcp_bridge from this server', nil,
                { reason = 'proxy_setup' })
        end
        -- c. Host and browser checks (DNS rebinding, web pages talking to loopback)
        if not hostAllowed(headers) then
            return ctx.fail('forbidden', 'Host must be 127.0.0.1, localhost or [::1]', nil, { reason = 'host' })
        end
        if browserRequest(headers) then
            return ctx.fail('forbidden', 'browser requests are refused', nil, { reason = 'browser' })
        end
        -- d. token configured and strong enough
        local state = tokenState()
        if state == 'no_token' then
            return ctx.fail('bridge_disabled', 'set mcp_bridge_token in server.cfg', nil, { reason = 'no_token' })
        elseif state == 'weak_token' then
            return ctx.fail('bridge_disabled', 'mcp_bridge_token is too weak or a placeholder: use 32+ random characters',
                nil, { reason = 'weak_token' })
        end
        -- e. token match. No header: refused, not counted. Wrong token: counted, and 429 while locked.
        local given = getHeader(headers, 'x-mcp-token')
        if type(given) ~= 'string' or given == '' then
            return ctx.fail('unauthorized', 'missing X-MCP-Token')
        end
        if not constantTimeEq(given, GetConvar('mcp_bridge_token', '')) then
            local locked = lockRemaining()
            if locked > 0 then
                return ctx.fail('too_many_failures', 'too many wrong tokens', nil, { retryAfterSec = locked })
            end
            noteFailure()
            return ctx.fail('unauthorized', 'bad X-MCP-Token')
        end
        -- Authenticated: remember the Node machine's interface addresses (trusted player endpoints).
        local addrsHeader = getHeader(headers, 'x-mcp-local-addrs')
        if type(addrsHeader) == 'string' then
            localAddrs = U.parseLocalAddrs(addrsHeader)
            localAddrsAt = os.time()
        end
        -- g. route
        local method = tostring(req.method or ''):upper()
        local path, query = parsePath(req.path)
        local handler = H[method] and H[method][path]
        if not handler then
            return ctx.fail('not_found', 'no route ' .. method .. ' ' .. path)
        end

        local function run(body)
            local ok2, e2 = pcall(handler, ctx, body, query)
            if not ok2 then
                ctx.fail('internal', tostring(e2))
            end
        end

        if method == 'GET' then
            return run({})
        end

        -- body: an empty one is {}; otherwise it must arrive within BODY_TIMEOUT_MS
        if tostring(getHeader(headers, 'content-length') or ''):match('^%s*0+%s*$') then
            return run({})
        end
        local got = false
        SetTimeout(BODY_TIMEOUT_MS, function()
            if got or ctx.done then return end
            ctx.fail('bad_request', 'request body not received')
        end)
        req.setDataHandler(function(data)
            got = true
            if ctx.done then return end
            data = data or ''
            if #data > MAX_BODY then
                return ctx.fail('bad_request', 'body exceeds 256 KiB')
            end
            local okj, parsed = pcall(json.decode, data == '' and '{}' or data)
            if not okj or type(parsed) ~= 'table' then
                return ctx.fail('bad_request', 'invalid JSON body')
            end
            run(parsed)
        end)
    end)
    if not ok then
        ctx.fail('internal', tostring(err))
    end
end)

print(('[%s] ready: HTTP bridge at /%s/ (loopback + X-MCP-Token).'):format(RES, RES))
print(('[%s] ################ DEV ONLY: never install this on a public or production server ################'):format(RES))
do
    local st = tokenState()
    if st == 'no_token' then
        print(('[%s] mcp_bridge_token is not set: all requests will be refused'):format(RES))
    elseif st == 'weak_token' then
        print(('[%s] mcp_bridge_token is weak or a placeholder (need 32+ random chars): all requests will be refused'):format(RES))
    else
        print(('[%s] token: ok'):format(RES))
    end
    print(('[%s] devMode=%s (mcp_bridge_dev), osAccess=%s (mcp_bridge_allow_os), execLimits=%s'):format(
        RES, tostring(convarTrue('mcp_bridge_dev')), tostring(convarTrue('mcp_bridge_allow_os')), tostring(U.EXEC_LIMITS)))
    if proxySetup() then
        print(('[%s] server.cfg sets up a proxy or relay: every request will be refused. Remove mcp_bridge from this server.'):format(RES))
    end
    if (tonumber(GetConvar('sv_maxclients', '0')) or 0) > 16 then
        print(('[%s] sv_maxclients is over 16: this looks like a public server. mcp_bridge is for a private dev server only.'):format(RES))
    end
end
