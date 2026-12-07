-- Shared helpers (loaded on both sides of mcp_bridge).
McpUtil = McpUtil or {}
local U = McpUtil

local MAX_DEPTH = 6

-- Make any Lua value safe for json.encode. Returns nil only for nil input.
function U.toSafe(v, depth, seen)
    depth = depth or 0
    seen = seen or {}
    local t = type(v)
    if t == 'nil' then
        return nil
    elseif t == 'string' or t == 'boolean' then
        return v
    elseif t == 'number' then
        if v ~= v or v == math.huge or v == -math.huge then
            return tostring(v)
        end
        return v
    elseif t == 'vector3' then
        return { x = v.x, y = v.y, z = v.z }
    elseif t == 'vector2' then
        return { x = v.x, y = v.y }
    elseif t == 'vector4' then
        return { x = v.x, y = v.y, z = v.z, w = v.w }
    elseif t == 'table' then
        if seen[v] then
            return '<cycle>'
        end
        if depth >= MAX_DEPTH then
            return '<depth>'
        end
        seen[v] = true
        local out = {}
        local n = #v
        local count = 0
        for _ in pairs(v) do
            count = count + 1
        end
        if count == n then
            for i = 1, n do
                local s = U.toSafe(v[i], depth + 1, seen)
                if s == nil then s = '<nil>' end
                out[i] = s
            end
        else
            for k, val in pairs(v) do
                local key = type(k) == 'string' and k or tostring(k)
                local s = U.toSafe(val, depth + 1, seen)
                if s == nil then s = '<nil>' end
                out[key] = s
            end
        end
        seen[v] = nil
        return out
    end
    return '<' .. t .. '>'
end

-- ---------------------------------------------------------------------------
-- Pure helpers (no natives, no side effects): token strength, address parsing, constant-time compare, dev-lock
-- decision, command guard, client payload sanitising. The server wires them to convars and players.
-- ---------------------------------------------------------------------------

local MIN_TOKEN_LEN = 32
local WEAK_TOKEN_PLAIN = { 'secret', 'example', 'password', 'placeholder', 'chars', 'set-via', 'pick-a', 'token' }
-- Alphabet, digit and keyboard walks. A secret that contains 8 characters in a row of one of these is refused.
local WALKS = { 'abcdefghijklmnopqrstuvwxyz', '01234567890', 'qwertyuiopasdfghjklzxcvbnm' }
local WALK_LEN = 8

-- Same rules as weakSecretReason in src/config.ts. Returns a reason string or nil. Never echoes the value.
function U.weakSecretReason(value, minLen)
    if #value < minLen then return 'too_short' end
    local distinct, n = {}, 0
    for i = 1, #value do
        local c = value:sub(i, i)
        if not distinct[c] then distinct[c] = true; n = n + 1 end
    end
    if n < math.min(8, math.floor(#value / 3)) then return 'few_distinct' end
    if #value <= 1024 then
        for p = 1, math.floor(#value / 2) do
            if value:sub(p + 1) == value:sub(1, #value - p) then return 'repeating' end
        end
    end
    local lower = value:lower()
    if lower:find('change.?me') then return 'placeholder' end
    for _, w in ipairs(WEAK_TOKEN_PLAIN) do
        if lower:find(w, 1, true) then return 'placeholder' end
    end
    for _, walk in ipairs(WALKS) do
        local rev = walk:reverse()
        for i = 1, #walk - WALK_LEN + 1 do
            if lower:find(walk:sub(i, i + WALK_LEN - 1), 1, true) or lower:find(rev:sub(i, i + WALK_LEN - 1), 1, true) then
                return 'sequence'
            end
        end
    end
    return nil
end

-- Returns 'no_token' | 'weak_token' | 'ok'. Never echoes the token.
function U.tokenState(token)
    if type(token) ~= 'string' or token == '' then return 'no_token' end
    if U.weakSecretReason(token, MIN_TOKEN_LEN) then return 'weak_token' end
    return 'ok'
end

function U.constantTimeEq(a, b)
    a, b = tostring(a), tostring(b)
    local diff = #a ~ #b
    local n = math.max(#a, #b)
    for i = 1, n do
        diff = diff | ((a:byte(i) or 0) ~ (b:byte(i) or 0))
    end
    return diff == 0
end

-- Header lookup, case-insensitive. Values given as arrays use the first element.
function U.getHeader(headers, name)
    if type(headers) ~= 'table' then return nil end
    name = name:lower()
    for k, v in pairs(headers) do
        if tostring(k):lower() == name then
            if type(v) == 'table' then v = v[1] end
            return v
        end
    end
    return nil
end

-- "ip", "ip:port", "[ip]:port", "::ffff:ip", "fe80::1%eth0" -> bare lowercase ip. nil when not a string.
function U.endpointIp(ep)
    if type(ep) ~= 'string' then return nil end
    local s = ep:lower():gsub('%s', '')
    if s == '' then return nil end
    local inner = s:match('^%[([^%]]+)%]')
    if inner then s = inner end
    if s:sub(1, 7) == '::ffff:' then s = s:sub(8) end
    local v4 = s:match('^(%d+%.%d+%.%d+%.%d+):%d+$')
    if v4 then s = v4 end
    s = s:gsub('%%.*$', '')
    if s == '' then return nil end
    return s
end

function U.isLoopbackIp(ip)
    if type(ip) ~= 'string' then return false end
    return ip == '::1' or ip:match('^127%.%d+%.%d+%.%d+$') ~= nil
end

-- Strict check for the HTTP peer address (exactly 127.0.0.1 or ::1).
function U.isLoopbackAddress(addr)
    if type(addr) ~= 'string' then return false end
    addr = addr:lower()
    local inner = addr:match('^%[([^%]]+)%]')
    if inner then addr = inner end
    if addr == '::1' then return true end
    if addr:match('^127%.0%.0%.1$') or addr:match('^127%.0%.0%.1:%d+$') then return true end
    if addr:match('^::ffff:127%.0%.0%.1$') or addr:match('^::ffff:127%.0%.0%.1:%d+$') then return true end
    return false
end

-- X-MCP-Local-Addrs: "ip,ip,..." -> set { [ip]=true }. At most 32 entries, each <= 45 chars, zones stripped.
function U.parseLocalAddrs(value)
    local set = {}
    if type(value) ~= 'string' then return set end
    local n = 0
    for item in value:gmatch('[^,]+') do
        item = item:gsub('%s', '')
        if item ~= '' and #item <= 45 and item:match('^[%x%.:%%%w]+$') then
            local ip = U.endpointIp(item)
            if ip and ip:match('^[%x%.:]+$') then
                set[ip] = true
                n = n + 1
                if n >= 32 then break end
            end
        end
    end
    return set
end

-- Proxy and CDN headers. Exact names plus name prefixes: anything a reverse proxy, load balancer or CDN adds to say
-- who the real client is. The node client sends none of these. A proxy that adds no header at all cannot be seen here.
local PROXY_EXACT = {
    ['forwarded'] = true, ['forwarded-for'] = true, ['via'] = true, ['client-ip'] = true, ['x-host'] = true,
    ['true-client-ip'] = true,
}
local PROXY_PREFIXES = {
    'x-forwarded', 'x-real', 'x-original', 'x-client', 'x-cluster-client', 'x-envoy', 'x-proxy', 'x-originating',
    'x-remote', 'x-true-client', 'x-arr-', 'x-azure', 'x-amzn', 'x-appengine', 'x-coming-from', 'x-host-',
    'cf-', 'cdn-', 'true-client', 'fastly-', 'akamai-', 'x-akamai', 'x-sucuri', 'x-vercel', 'fly-', 'x-nginx',
}

function U.isProxyHeader(name)
    name = tostring(name):lower()
    if PROXY_EXACT[name] then return true end
    for _, p in ipairs(PROXY_PREFIXES) do
        if name:sub(1, #p) == p then return true end
    end
    return false
end

function U.isProxied(headers)
    if type(headers) ~= 'table' then return false end
    for k in pairs(headers) do
        if U.isProxyHeader(k) then return true end
    end
    return false
end

-- Server convars that say the server runs behind a proxy or relay. With any of them set the bridge refuses every
-- request, because a proxy makes outside requests arrive from loopback.
U.PROXY_SETUP_CONVARS = { 'sv_proxyIPRanges', 'sv_forceIndirectListing', 'sv_listingHostOverride', 'sv_listingIpOverride' }

local function loopbackHostName(h)
    return h == '127.0.0.1' or h == 'localhost' or h == '[::1]'
end

function U.hostAllowed(headers)
    local host = U.getHeader(headers, 'host')
    if type(host) ~= 'string' then return false end
    host = host:lower()
    local name = host:match('^(%[[^%]]+%]):?%d*$') or host:match('^([^:%[%]]+):?%d*$')
    return name ~= nil and loopbackHostName(name)
end

-- True when the request looks like it came from a web page (fetch metadata, or a non-loopback Origin).
function U.browserRequest(headers)
    if U.getHeader(headers, 'sec-fetch-site') ~= nil or U.getHeader(headers, 'sec-fetch-mode') ~= nil then
        return true
    end
    local origin = U.getHeader(headers, 'origin')
    if origin == nil then return false end
    origin = tostring(origin):lower()
    local rest = origin:match('^https?://(.+)$')
    if not rest then return true end
    local name = rest:match('^(%[[^%]]+%]):?%d*$') or rest:match('^([^:%[%]/]+):?%d*$')
    return not (name ~= nil and loopbackHostName(name))
end

-- Dev lock decision. In: { players=n, untrusted=n, maxPlayers=n, allowRemote=bool }.
-- Out: locked(bool), reason('untrusted_player'|'too_many_players'|nil).
function U.devLockDecision(s)
    if not s.allowRemote and (s.untrusted or 0) > 0 then
        return true, 'untrusted_player'
    end
    if (s.players or 0) > (s.maxPlayers or 2) then
        return true, 'too_many_players'
    end
    return false, nil
end

-- Console command guard. Splits like the console (';' and newlines), strips double quotes, lowercases the verb.
-- Returns true + reason when the command must be refused.
local DANGEROUS_VERBS = {
    exec = true, set = true, sets = true, setr = true, seta = true, setu = true, toggle = true, vstr = true,
    add_ace = true, remove_ace = true, add_principal = true, remove_principal = true,
    endpoint_add_tcp = true, endpoint_add_udp = true, load_server_cfg = true, quit = true,
}
local LIFECYCLE_VERBS = { stop = true, start = true, restart = true, ensure = true, refresh = true }
local SENSITIVE_NAMES = { 'password', 'token', 'secret', 'licensekey', 'apikey', 'connection_string' }

local function sensitiveName(name)
    if name:sub(1, 11) == 'mcp_bridge_' then return true end
    for _, w in ipairs(SENSITIVE_NAMES) do
        if name:find(w, 1, true) then return true end
    end
    return false
end

function U.guardCommand(command, bridgeName)
    local bridge = tostring(bridgeName or 'mcp_bridge'):lower()
    for segment in (tostring(command) .. ';'):gmatch('([^;\r\n]*)[;\r\n]') do
        local toks = {}
        for tok in segment:gsub('"', ''):gmatch('%S+') do
            toks[#toks + 1] = tok:lower()
        end
        local verb = toks[1]
        if verb then
            if DANGEROUS_VERBS[verb] or verb:sub(1, 5) == 'rcon_' or verb:sub(1, 3) == 'sv_' or verb:sub(1, 3) == 'txa' then
                return true, 'verb'
            end
            if sensitiveName(verb) then return true, 'sensitive_name' end
            if toks[2] and sensitiveName(toks[2]) then return true, 'sensitive_name' end
            if LIFECYCLE_VERBS[verb] then
                for i = 2, #toks do
                    if toks[i] == bridge or toks[i]:sub(1, 1) == '[' then return true, 'lifecycle' end
                end
            end
        end
    end
    return false, nil
end

-- Convars whose value an exec chunk never reads (it gets the default instead).
function U.secretConvarName(name)
    name = tostring(name or ''):lower()
    for _, w in ipairs(SENSITIVE_NAMES) do
        if name:find(w, 1, true) then return true end
    end
    return false
end

-- Convars an exec chunk may not write: the same names `set` refuses through guardCommand.
function U.convarWriteRefused(name)
    name = tostring(name or ''):lower()
    return sensitiveName(name) or name:sub(1, 5) == 'rcon_' or name:sub(1, 3) == 'sv_' or name:sub(1, 3) == 'txa'
end

-- Resource file paths an exec chunk may read: relative, inside the resource, no '..', no drive or root.
function U.resourcePathAllowed(path)
    if type(path) ~= 'string' or path == '' then return false end
    local p = path:gsub('\\', '/')
    if p:sub(1, 1) == '/' or p:find('^%a:') or p:find('\0', 1, true) then return false end
    for seg in p:gmatch('[^/]+') do
        if seg == '..' then return false end
    end
    return true
end

-- Strip control characters from a display name and cut it to n (default 64) characters.
function U.cleanName(s, n)
    s = tostring(s == nil and '' or s):gsub('%c', '')
    return s:sub(1, n or 64)
end

local function clip(s, n)
    s = tostring(s == nil and '' or s)
    if #s > n then return s:sub(1, n) end
    return s
end

local function clipLeaves(v, n, depth)
    local t = type(v)
    if t == 'string' then return clip(v, n) end
    if t ~= 'table' then return v end
    if depth >= 8 then return '<depth>' end
    local out = {}
    for k, x in pairs(v) do
        if type(k) == 'string' then k = clip(k, 200) end
        out[k] = clipLeaves(x, n, depth + 1)
    end
    return out
end

-- ---------------------------------------------------------------------------
-- /input: fixed limits, spec validation and the client command filter
-- ---------------------------------------------------------------------------

U.INPUT_LIMITS = { maxHoldMs = 2000, maxControls = 4, maxControlId = 360, perSecond = 5, commandMaxLen = 64 }

local function asInteger(v)
    local mt = math.type(v)
    if mt == 'integer' then return v end
    if mt == 'float' and v == v and v >= -2 ^ 53 and v <= 2 ^ 53 and v == math.floor(v) then
        return math.tointeger(v)
    end
    return nil
end

-- Boolean natives are not always booleans in Lua: IsNuiFocused returns the number 1 on build 3258. true, or a
-- non-zero number, counts as true. Everything else (false, 0, nil) is false.
function U.nativeTrue(v)
    return v == true or (type(v) == 'number' and v ~= 0)
end

-- Builds a NEW table from validated values only. Returns it, or nil + message. Unknown keys are never copied.
function U.validateInputSpec(spec)
    local L = U.INPUT_LIMITS
    if type(spec) ~= 'table' then return nil, 'input must be an object' end
    local kind = spec.kind
    if kind ~= 'control' and kind ~= 'command' and kind ~= 'probe' then
        return nil, 'kind must be "control", "command" or "probe"'
    end
    local out = { kind = kind }
    if kind == 'probe' then return out end

    local hold = 100
    if spec.holdMs ~= nil then
        if type(spec.holdMs) ~= 'number' or spec.holdMs ~= spec.holdMs then
            return nil, 'holdMs must be a number'
        end
        if spec.holdMs < 0 or spec.holdMs >= L.maxHoldMs + 1 then
            return nil, 'holdMs must be between 0 and ' .. L.maxHoldMs
        end
        hold = math.tointeger(math.floor(spec.holdMs))
        if not hold then return nil, 'holdMs must be a number' end
    end
    out.holdMs = hold

    if kind == 'control' then
        local c = spec.controls
        if type(c) ~= 'table' then return nil, 'controls must be an array' end
        local n = 0
        for _ in pairs(c) do n = n + 1 end
        if n < 1 or n > L.maxControls or #c ~= n then
            return nil, 'controls must be an array of 1 to ' .. L.maxControls .. ' integers'
        end
        local list, seen = {}, {}
        for i = 1, n do
            local id = asInteger(c[i])
            if not id or id < 0 or id > L.maxControlId then
                return nil, 'each control must be an integer from 0 to ' .. L.maxControlId
            end
            if seen[id] then return nil, 'controls must be distinct' end
            seen[id] = true
            list[i] = id
        end
        out.controls = list
        return out
    end

    local cmd = spec.command
    if type(cmd) ~= 'string' or #cmd < 1 or #cmd > L.commandMaxLen then
        return nil, 'command must be a string of 1 to ' .. L.commandMaxLen .. ' characters'
    end
    if not cmd:find('^%+?[%w_%.:%-]+$') then return nil, 'command has characters that are not allowed' end
    local first = cmd:sub(1, 1)
    if first == '-' or first == '~' or cmd:sub(1, 2) == '+-' then return nil, 'command must not start with "-" or "~"' end
    out.command = cmd
    return out
end

local CLIENT_DENY_VERBS = {
    quit = true, exit = true, disconnect = true, connect = true, bind = true, rbind = true, unbind = true,
    unbindall = true, exec = true, set = true, seta = true, sets = true, setr = true, loadlevel = true,
    nui_devtools = true,
}

-- true when a client console command must not be run by /input (mirror of CLIENT_DENY_VERBS in gameTools.ts, plus mcp).
function U.guardClientCommand(cmd)
    local verb = tostring(cmd or ''):lower():gsub('^%s+', ''):gsub('^%+', '')
    if CLIENT_DENY_VERBS[verb] then return true end
    for _, prefix in ipairs({ 'net_', 'cl_', 'cfx_', 'mcp' }) do
        if verb:sub(1, #prefix) == prefix then return true end
    end
    return false
end

-- true when `name` is in a GetRegisteredCommands() list. FiveM lists '+x' and '-x' with their sign, so the exact name
-- counts. A '+x' or '-x' also counts when only the bare 'x' is listed (older builds). Case-insensitive like the console.
function U.commandListed(list, name)
    if type(list) ~= 'table' or type(name) ~= 'string' then return false end
    local want = name:lower()
    local bare = (want:gsub('^[%+%-]', ''))
    for _, c in ipairs(list) do
        if type(c) == 'table' and type(c.name) == 'string' then
            local n = c.name:lower()
            if n == want or n == bare then return true end
        end
    end
    return false
end

-- ---------------------------------------------------------------------------
-- /world: fixed limits, spec validation and the reply sanitizer
-- ---------------------------------------------------------------------------

U.WORLD_LIMITS = {
    maxRadius = 100, maxList = 50, maxModels = 10, maxAlive = 10, maxSpawnsPerStart = 50,
    maxSpawnDistance = 200, maxTargetHoldMs = 10000, maxWaitMs = 3000, perSecond = 5,
    coordAbs = 16000, zMin = -500, zMax = 3000,
}

local WORLD_ACTIONS = {
    teleport = true, waypoint = true, look = true, list = true, spawn = true, delete = true,
    targetOpen = true, targetRelease = true, probe = true,
}
local WORLD_TYPES = { object = true, ped = true, vehicle = true }
local TARGET_COMMANDS = { ['+playerTarget'] = true, ['playerTarget'] = true, ['+ox_target'] = true }
local TARGET_RES = { ['qb-target'] = true, ['ox_target'] = true }

-- A finite number inside lo..hi, or nil.
local function fnum(v, lo, hi)
    if type(v) == 'number' and v == v and v >= lo and v <= hi then return v + 0.0 end
    return nil
end

-- A model: a name (letters, digits, underscore, 1 to 64) or an integer hash, normalized to a signed 32-bit integer.
local function validModel(v)
    if type(v) == 'string' then
        if v:find('^[%w_]+$') and #v <= 64 then return v end
        return nil
    end
    local n = asInteger(v)
    if n and n >= -2147483648 and n <= 4294967295 then
        if n > 2147483647 then n = n - 4294967296 end
        return n
    end
    return nil
end

local function validAim(a)
    if type(a) ~= 'table' then return nil, 'aim must be an object' end
    local L = U.WORLD_LIMITS
    local kinds = 0
    local out = {}
    if a.x ~= nil or a.y ~= nil or a.z ~= nil then
        kinds = kinds + 1
        local c = L.coordAbs
        local x, y, z = fnum(a.x, -c, c), fnum(a.y, -c, c), fnum(a.z, L.zMin, L.zMax)
        if not (x and y and z) then return nil, 'aim x, y, z must be numbers in range' end
        out.x, out.y, out.z = x, y, z
    end
    if a.netId ~= nil then
        kinds = kinds + 1
        local n = asInteger(a.netId)
        if not n or n < 1 or n > 65535 then return nil, 'aim netId must be an integer from 1 to 65535' end
        out.netId = n
    end
    if a.spawnId ~= nil then
        kinds = kinds + 1
        if type(a.spawnId) ~= 'string' or #a.spawnId > 8 or not a.spawnId:find('^w%d+$') then
            return nil, 'aim spawnId must look like w1'
        end
        out.spawnId = a.spawnId
    end
    if a.model ~= nil then
        kinds = kinds + 1
        local m = validModel(a.model)
        if m == nil then return nil, 'aim model must be a name or an integer hash' end
        out.model = m
        local r = a.radius == nil and 30.0 or fnum(a.radius, 1, L.maxRadius)
        if not r then return nil, 'aim radius must be 1 to ' .. L.maxRadius end
        out.radius = r
    end
    if kinds ~= 1 then return nil, 'aim needs exactly one of x/y/z, netId, spawnId, model' end
    return out
end

local function validModelList(list)
    if type(list) ~= 'table' then return nil, 'models must be an array' end
    local n = 0
    for _ in pairs(list) do n = n + 1 end
    if n < 1 or n > U.WORLD_LIMITS.maxModels or #list ~= n then
        return nil, 'models must be an array of 1 to ' .. U.WORLD_LIMITS.maxModels .. ' names or hashes'
    end
    local out = {}
    for i = 1, n do
        local m = validModel(list[i])
        if m == nil then return nil, 'each model must be a name or an integer hash' end
        out[i] = m
    end
    return out
end

-- Builds a NEW table from validated values only. Returns it, or nil + message. Unknown keys are never copied.
function U.validateWorldSpec(spec)
    local L = U.WORLD_LIMITS
    if type(spec) ~= 'table' then return nil, 'world request must be an object' end
    local action = spec.action
    if type(action) ~= 'string' or not WORLD_ACTIONS[action] then return nil, 'unknown action' end
    local out = { action = action }
    local c = L.coordAbs
    if spec.holdId ~= nil then
        if type(spec.holdId) ~= 'string' or #spec.holdId > 64 or not spec.holdId:find('^[%w%-]+$') then
            return nil, 'holdId is not valid'
        end
        out.holdId = spec.holdId
    end
    if action == 'probe' then return out end
    if action == 'targetRelease' then return out end

    if action == 'teleport' then
        local mode = spec.mode
        if mode ~= 'coords' and mode ~= 'waypoint' then return nil, 'mode must be "coords" or "waypoint"' end
        out.mode = mode
        if mode == 'coords' then
            local x, y = fnum(spec.x, -c, c), fnum(spec.y, -c, c)
            if not (x and y) then return nil, 'x and y must be numbers within +-' .. c end
            out.x, out.y = x, y
        end
        if spec.z ~= nil then
            local z = fnum(spec.z, L.zMin, L.zMax)
            if not z then return nil, 'z must be between ' .. L.zMin .. ' and ' .. L.zMax end
            if mode == 'coords' then out.z = z end
        end
        if spec.heading ~= nil then
            local h = fnum(spec.heading, 0, 360)
            if not h then return nil, 'heading must be 0 to 360' end
            out.heading = h
        end
        if spec.method ~= nil then
            if spec.method ~= 'command' and spec.method ~= 'native' then return nil, 'method must be "command" or "native"' end
            out.method = spec.method
        end
        if spec.prefer ~= nil then
            if spec.prefer ~= 'auto' and spec.prefer ~= 'command' and spec.prefer ~= 'native' then
                return nil, 'prefer must be "auto", "command" or "native"'
            end
            out.prefer = spec.prefer
        end
        if spec.keepVehicle ~= nil and type(spec.keepVehicle) ~= 'boolean' then return nil, 'keepVehicle must be a boolean' end
        out.keepVehicle = spec.keepVehicle ~= false
        if spec.ground ~= nil and type(spec.ground) ~= 'boolean' then return nil, 'ground must be a boolean' end
        if mode == 'coords' then
            if spec.ground == nil then out.ground = out.z == nil else out.ground = spec.ground end
            if out.z == nil and not out.ground then return nil, 'z is needed when ground is false' end
        else
            out.ground = true
        end
        return out
    end

    if action == 'waypoint' then
        local op = spec.op
        if op ~= 'get' and op ~= 'set' and op ~= 'clear' then return nil, 'op must be get, set or clear' end
        out.op = op
        if op == 'set' then
            local x, y = fnum(spec.x, -c, c), fnum(spec.y, -c, c)
            if not (x and y) then return nil, 'x and y must be numbers within +-' .. c end
            out.x, out.y = x, y
        end
        return out
    end

    if action == 'look' then
        local aim, m = validAim(spec.aim)
        if not aim then return nil, m end
        out.aim = aim
        if spec.offsetZ ~= nil then
            local o = fnum(spec.offsetZ, -5, 5)
            if not o then return nil, 'offsetZ must be -5 to 5' end
            out.offsetZ = o
        end
        if spec.turnPed ~= nil and type(spec.turnPed) ~= 'boolean' then return nil, 'turnPed must be a boolean' end
        out.turnPed = spec.turnPed == true
        local rl = spec.rayLength == nil and 20.0 or fnum(spec.rayLength, 2, 50)
        if not rl then return nil, 'rayLength must be 2 to 50' end
        out.rayLength = rl
        return out
    end

    if action == 'list' then
        if spec.x ~= nil or spec.y ~= nil or spec.z ~= nil then
            local x, y, z = fnum(spec.x, -c, c), fnum(spec.y, -c, c), fnum(spec.z, L.zMin, L.zMax)
            if not (x and y and z) then return nil, 'x, y, z must be numbers in range' end
            out.x, out.y, out.z = x, y, z
        end
        local r = spec.radius == nil and 20.0 or fnum(spec.radius, 1, L.maxRadius)
        if not r then return nil, 'radius must be 1 to ' .. L.maxRadius end
        out.radius = r
        if spec.types ~= nil then
            if type(spec.types) ~= 'table' then return nil, 'types must be an array' end
            local n = 0
            for _ in pairs(spec.types) do n = n + 1 end
            if n < 1 or n > 3 or #spec.types ~= n then return nil, 'types must hold 1 to 3 entries' end
            local list, seen = {}, {}
            for i = 1, n do
                local t = spec.types[i]
                if type(t) ~= 'string' or not WORLD_TYPES[t] or seen[t] then return nil, 'types: object, ped or vehicle, each once' end
                seen[t] = true
                list[i] = t
            end
            out.types = list
        else
            out.types = { 'object', 'ped', 'vehicle' }
        end
        if spec.models ~= nil then
            local list, m = validModelList(spec.models)
            if not list then return nil, m end
            out.models = list
        end
        local lim = spec.limit == nil and 20 or asInteger(spec.limit)
        if not lim or lim < 1 or lim > L.maxList then return nil, 'limit must be 1 to ' .. L.maxList end
        out.limit = lim
        if spec.includePlayers ~= nil and type(spec.includePlayers) ~= 'boolean' then return nil, 'includePlayers must be a boolean' end
        out.includePlayers = spec.includePlayers == true
        return out
    end

    if action == 'spawn' then
        local kind = spec.kind
        if type(kind) ~= 'string' or not WORLD_TYPES[kind] then return nil, 'kind must be object, ped or vehicle' end
        out.kind = kind
        local m = validModel(spec.model)
        if m == nil then return nil, 'model must be a name or an integer hash' end
        out.model = m
        local x, y, z = fnum(spec.x, -c, c), fnum(spec.y, -c, c), fnum(spec.z, L.zMin, L.zMax)
        if not (x and y and z) then return nil, 'x, y, z are required numbers in range' end
        out.x, out.y, out.z = x, y, z
        local h = spec.heading == nil and 0.0 or fnum(spec.heading, 0, 360)
        if not h then return nil, 'heading must be 0 to 360' end
        out.heading = h
        for _, k in ipairs({ 'freeze', 'ground', 'networked' }) do
            if spec[k] ~= nil and type(spec[k]) ~= 'boolean' then return nil, k .. ' must be a boolean' end
        end
        if spec.freeze == nil then out.freeze = kind ~= 'vehicle' else out.freeze = spec.freeze end
        if spec.ground == nil then out.ground = kind ~= 'ped' else out.ground = spec.ground end
        out.networked = spec.networked == true
        return out
    end

    if action == 'delete' then
        if spec.all ~= nil and type(spec.all) ~= 'boolean' then return nil, 'all must be a boolean' end
        if spec.all == true then
            if spec.spawnId ~= nil then return nil, 'give spawnId or all, not both' end
            out.all = true
            return out
        end
        if type(spec.spawnId) ~= 'string' or #spec.spawnId > 8 or not spec.spawnId:find('^w%d+$') then
            return nil, 'delete needs spawnId (like w1) or all'
        end
        out.spawnId = spec.spawnId
        return out
    end

    -- targetOpen
    if type(spec.res) ~= 'string' or not TARGET_RES[spec.res] then return nil, 'res must be qb-target or ox_target' end
    out.res = spec.res
    if type(spec.command) ~= 'string' or not TARGET_COMMANDS[spec.command] then
        return nil, 'command must be +playerTarget, playerTarget or +ox_target'
    end
    out.command = spec.command
    if spec.toggle ~= nil and type(spec.toggle) ~= 'boolean' then return nil, 'toggle must be a boolean' end
    out.toggle = spec.toggle == true
    if spec.aim ~= nil then
        local aim, m = validAim(spec.aim)
        if not aim then return nil, m end
        out.aim = aim
    end
    local wait = spec.waitMs == nil and 1500 or fnum(spec.waitMs, 100, L.maxWaitMs)
    if not wait then return nil, 'waitMs must be 100 to ' .. L.maxWaitMs end
    out.waitMs = math.floor(wait)
    if spec.focus ~= nil and type(spec.focus) ~= 'boolean' then return nil, 'focus must be a boolean' end
    out.focus = spec.focus ~= false
    if spec.focusControl ~= nil then
        local fc = asInteger(spec.focusControl)
        if fc ~= 238 and fc ~= 24 and fc ~= 25 then return nil, 'focusControl must be 238, 24 or 25' end
        out.focusControl = fc
    end
    local hold = spec.holdMs == nil and 8000 or fnum(spec.holdMs, 1000, L.maxTargetHoldMs)
    if not hold then return nil, 'holdMs must be 1000 to ' .. L.maxTargetHoldMs end
    out.holdMs = math.floor(hold)
    return out
end

-- Reply shape for /world. A spec value is a type name, or a table for a nested block.
local WORLD_ERRORS = {
    bad_request = true, world_busy = true, not_found = true, model_not_loaded = true, limit_reached = true,
    too_far = true, no_waypoint = true, target_unavailable = true, command_unknown = true,
}

local function round3(n)
    return math.floor(n * 1000 + 0.5) / 1000
end

local function pick(tbl, spec)
    local out = {}
    if type(tbl) ~= 'table' then return out end
    for key, t in pairs(spec) do
        local v = tbl[key]
        if v ~= nil then
            if type(t) == 'table' then
                if type(v) == 'table' then out[key] = pick(v, t) end
            elseif t == 'num' then
                if type(v) == 'number' and v == v then out[key] = round3(math.max(-1e9, math.min(1e9, v))) end
            elseif t == 'int' then
                local n = asInteger(v)
                if n then out[key] = math.max(-2147483648, math.min(4294967295, n)) end
            elseif t == 'bool' then
                if type(v) == 'boolean' then out[key] = v end
            elseif t == 'str' then
                if type(v) == 'string' then out[key] = U.cleanName(v, 64) end
            elseif t == 'vec' then
                if type(v) == 'table' and type(v.x) == 'number' and type(v.y) == 'number' then
                    local cc = U.WORLD_LIMITS.coordAbs * 4
                    local z = type(v.z) == 'number' and v.z or 0
                    if v.x == v.x and v.y == v.y and z == z then
                        out[key] = {
                            x = round3(math.max(-cc, math.min(cc, v.x))),
                            y = round3(math.max(-cc, math.min(cc, v.y))),
                            z = round3(math.max(-cc, math.min(cc, z))),
                        }
                    end
                end
            elseif t == 'strs' then
                if type(v) == 'table' then
                    local list = {}
                    for i = 1, math.min(#v, 50) do
                        if type(v[i]) == 'string' then list[#list + 1] = U.cleanName(v[i], 16) end
                    end
                    out[key] = list
                end
            end
        end
    end
    return out
end

local AIM_SPEC = {
    point = 'vec', cam = 'vec', yawError = 'num', pitchError = 'num', aimed = 'bool', hit = 'bool', endCoords = 'vec',
    hitDistance = 'num', hitType = 'str', hitHash = 'int', hitNetId = 'int', hitSpawnId = 'str', hitIsTarget = 'bool',
    pedDistance = 'num', before = { relHeading = 'num', relPitch = 'num' },
}
local ENTITY_SPEC = {
    type = 'str', hash = 'int', hashHex = 'str', model = 'str', coords = 'vec', heading = 'num', distance = 'num',
    netId = 'int', script = 'str', mission = 'bool', frozen = 'bool', attached = 'bool', visible = 'bool', spawnId = 'str',
}
local TELEPORT_SPEC = {
    method = 'str', fallbackFrom = 'str', commandSkipped = 'str', from = 'vec', goal = 'vec', to = 'vec', heading = 'num',
    distance = 'num', arrived = 'bool', groundFound = 'bool', inVehicle = 'bool', keptVehicle = 'bool',
    settled = 'vec', drift = 'num', falling = 'bool',
}
local TARGET_SPEC = {
    res = 'str', command = 'str', holdId = 'str', success = 'bool', focused = 'bool', aim = AIM_SPEC, deadlineMs = 'int',
}

function U.sanitizeWorld(payload)
    if type(payload) ~= 'table' then return { ok = false, error = 'lua_error', message = 'malformed client reply' } end
    local o = { ok = payload.ok == true }
    if not o.ok then
        local e = payload.error
        o.error = WORLD_ERRORS[e] and e or 'lua_error'
        o.message = clip(payload.message, 300)
    end
    local top = pick(payload, {
        alive = 'int', spawnsLeft = 'int', total = 'int', released = 'bool', deleted = 'strs', failed = 'strs',
        gone = 'strs', entity = ENTITY_SPEC, teleport = TELEPORT_SPEC, aim = AIM_SPEC, target = TARGET_SPEC,
        waypoint = { exists = 'bool', x = 'num', y = 'num' },
    })
    for k, v in pairs(top) do o[k] = v end
    -- Words the MCP prints as its own text are reduced to fixed values here. commandSkipped is set by the server only.
    if type(o.teleport) == 'table' then
        local t = o.teleport
        if t.method ~= 'command' and t.method ~= 'native' then t.method = nil end
        if t.fallbackFrom ~= 'command' then t.fallbackFrom = nil end
        t.commandSkipped = nil
    end
    if type(payload.entities) == 'table' then
        local rows = {}
        for i = 1, math.min(#payload.entities, U.WORLD_LIMITS.maxList) do
            rows[#rows + 1] = pick(payload.entities[i], ENTITY_SPEC)
        end
        o.entities = rows
    end
    return o
end

-- Player-controlled replies are reduced to a fixed shape with size limits before they reach the MCP.
-- kind 'exec': {ok, error, message, traceback, prints, results, durationMs}
-- kind 'test': {ok, error, message, results = {{name, pass, ms, error}}}
function U.sanitizeClientPayload(kind, payload)
    local out = {}
    if type(payload) ~= 'table' then
        return { ok = false, error = 'lua_error', message = 'malformed client reply' }
    end
    if kind == 'world' then return U.sanitizeWorld(payload) end
    if kind == 'input' then
        local o = { ok = payload.ok == true }
        if not o.ok then
            local e = payload.error
            if e == 'input_busy' or e == 'command_unknown' or e == 'bad_request' then o.error = e else o.error = 'lua_error' end
            o.message = clip(payload.message, 500)
        end
        local k = payload.kind
        if k == 'control' or k == 'command' or k == 'probe' then o.kind = k end
        local function int(v, lo, hi)
            local n = tonumber(v) or 0
            if n ~= n then n = 0 end
            n = math.max(lo, math.min(hi, n))
            return math.tointeger(math.floor(n)) or lo
        end
        o.frames = int(payload.frames, 0, 1000)
        o.durationMs = int(payload.durationMs, 0, 2 ^ 31)
        if type(payload.seen) == 'table' then
            local seen = {}
            for i = 1, math.min(#payload.seen, 4) do
                local r = payload.seen[i]
                if type(r) == 'table' then
                    seen[#seen + 1] = {
                        control = int(r.control, 0, 360),
                        pressed = r.pressed == true,
                        justPressed = r.justPressed == true,
                        disabledJustPressed = r.disabledJustPressed == true,
                        justReleased = r.justReleased == true,
                    }
                end
            end
            o.seen = seen
        end
        if type(payload.registered) == 'boolean' then o.registered = payload.registered end
        if type(payload.releaseRegistered) == 'boolean' then o.releaseRegistered = payload.releaseRegistered end
        if type(payload.nuiFocusedAfter) == 'boolean' then o.nuiFocusedAfter = payload.nuiFocusedAfter end
        o.nuiFocused = payload.nuiFocused == true
        o.pauseMenu = payload.pauseMenu == true
        if type(payload.screen) == 'table' and tonumber(payload.screen.w) and tonumber(payload.screen.h) then
            o.screen = { w = int(payload.screen.w, 1, 16384), h = int(payload.screen.h, 1, 16384) }
        end
        return o
    end
    out.ok = payload.ok == true
    if not out.ok then
        local e = payload.error
        if kind == 'test' and e == 'resource_not_started' then
            out.error = e
        elseif e == 'compile_error' then
            out.error = e
        else
            out.error = 'lua_error'
        end
        out.message = clip(payload.message, 1000)
    end
    if kind == 'exec' then
        out.durationMs = math.floor(tonumber(payload.durationMs) or 0)
        if payload.traceback ~= nil then out.traceback = clip(payload.traceback, 4000) end
        local prints = {}
        if type(payload.prints) == 'table' then
            for i = 1, math.min(#payload.prints, 200) do
                prints[i] = clip(payload.prints[i], 1000)
            end
        end
        out.prints = prints
        local results = {}
        if type(payload.results) == 'table' then
            for i = 1, math.min(#payload.results, 200) do
                local s = U.toSafe(payload.results[i])
                if s == nil then s = '<nil>' end
                results[i] = clipLeaves(s, 4096, 0)
            end
        end
        out.results = results
    else
        local results = {}
        if type(payload.results) == 'table' then
            for i = 1, math.min(#payload.results, 500) do
                local r = payload.results[i]
                if type(r) ~= 'table' then
                    results[i] = { name = clip(r, 200), pass = false, ms = 0, error = 'malformed test result' }
                else
                    local e = { name = clip(r.name, 200), pass = r.pass == true, ms = tonumber(r.ms) or 0 }
                    if r.error ~= nil then e.error = clip(r.error, 1000) end
                    results[i] = e
                end
            end
        end
        out.results = results
    end
    return out
end

-- Names that exec chunks never see unless mcp_bridge_allow_os is on (server only).
local BLOCKED_NAMES = {
    'io', 'package', 'debug', 'require', 'dofile', 'loadfile', 'loadstring', 'getfenv', 'setfenv',
}
U.BLOCKED_NAMES = BLOCKED_NAMES
-- Natives that write files, start or stop resources, reach the network, replace the HTTP handler or call any native
-- by hash. Hidden from exec chunks unless mcp_bridge_allow_os is on. Missing ones (client side) simply stay nil.
local POLICY_BLOCKED = {
    'SaveResourceFile', 'StartResource', 'StopResource', 'PerformHttpRequest', 'PerformHttpRequestInternal',
    'PerformHttpRequestInternalEx', 'SetHttpHandler', 'RegisterConsoleListener',
}
U.POLICY_BLOCKED = POLICY_BLOCKED
-- Blocked names can never be written into the real _G, even with allowOs on.
local BLOCKED_SET = {}
for _, name in ipairs(BLOCKED_NAMES) do BLOCKED_SET[name] = true end
for _, name in ipairs(POLICY_BLOCKED) do BLOCKED_SET[name] = true end
for _, name in ipairs({ 'ExecuteCommand', 'GetConvar', 'GetConvarInt', 'GetConvarBool', 'GetConvarFloat', 'SetConvar',
    'SetConvarReplicated', 'SetConvarServerInfo', 'LoadResourceFile', 'Citizen', 'CreateThread', 'CreateThreadNow',
    'SetTimeout', 'Wait', 'pcall', 'xpcall', 'coroutine', 'string', 'load', 'print' }) do
    BLOCKED_SET[name] = true
end
-- Globals created by exec chunks through _G.x = v (only these may be overwritten later).
local PERSISTED = {}

local rawLoad = load
local rawPcall = pcall
local rawXpcall = xpcall
local traceback = debug.traceback
local coCreate, coResume, coRunning = coroutine.create, coroutine.resume, coroutine.running
local unpack = table.unpack

-- ---------------------------------------------------------------------------
-- exec limits. FiveM's Lua has no debug.sethook, so the chunk is instrumented instead: a tick call goes into every
-- loop body (after `do` and `repeat`), every function body and in front of every `goto`. Code from the chunk can
-- then not loop or recurse without passing the tick, wherever it runs (the chunk, a coroutine, a thread or an event
-- handler it registered). The tick is a parameter with a random name, so the chunk cannot see or replace it.
-- ---------------------------------------------------------------------------
local TICKS_PER_MS = 20000           -- tick budget used when the clock does not move (clients update it per frame)
local CHECK_EVERY = 32               -- ticks between clock and memory checks
local THREAD_SLICE_MS = 5000         -- code outside the chunk itself: longest run without yielding
local MEM_LIMIT_KB = 256 * 1024      -- Lua heap growth allowed while one limiter runs
local MAX_REP_BYTES = 16 * 1024 * 1024

U.EXEC_LIMITS = true
U.THREAD_SLICE_MS = THREAD_SLICE_MS

-- string.rep with a size cap. Patched in mcp_bridge's own Lua state only (other resources are not affected), so
-- ('x'):rep(n) is covered too.
do
    local rawRep = string.rep
    string.rep = function(s, n, sep)
        local count = math.tointeger(tonumber(n) or 0) or math.floor(tonumber(n) or 0)
        if count > 0 then
            local size = #tostring(s) * count + (sep ~= nil and #tostring(sep) * (count - 1) or 0)
            if size > MAX_REP_BYTES then
                error(('string.rep refused: result of %d bytes is over the 16 MiB limit'):format(size), 2)
            end
        end
        return rawRep(s, n, sep)
    end
end

-- Inserts `;T();` after every `do`, `repeat` and function parameter list, and in front of every `goto`. Strings,
-- long strings, comments (including CfxLua /* */) and backtick hashes are skipped, so their text is never changed.
-- No newline is added, so error line numbers stay the same.
function U.instrument(code, T)
    local ins = ';' .. T .. '();'
    local out, pos, i, n = {}, 1, 1, #code
    local wantParen, inParams = false, false
    local function cut(at, text)
        out[#out + 1] = code:sub(pos, at)
        out[#out + 1] = text
        pos = at + 1
    end
    while i <= n do
        local c = code:sub(i, i)
        if c == '-' and code:sub(i + 1, i + 1) == '-' then
            local eq = code:match('^%[(=*)%[', i + 2)
            if eq then
                local e = code:find(']' .. eq .. ']', i + 4 + #eq, true)
                i = e and e + #eq + 2 or n + 1
            else
                local e = code:find('\n', i + 2, true)
                i = e and e + 1 or n + 1
            end
        elseif c == '/' and code:sub(i + 1, i + 1) == '*' then
            local e = code:find('*/', i + 2, true)
            i = e and e + 2 or n + 1
        elseif c == '[' and code:find('^%[=*%[', i) then
            local eq = code:match('^%[(=*)%[', i)
            local e = code:find(']' .. eq .. ']', i + 2 + #eq, true)
            i = e and e + #eq + 2 or n + 1
        elseif c == '"' or c == "'" or c == '`' then
            local j = i + 1
            while j <= n do
                local d = code:sub(j, j)
                if d == '\\' then
                    j = j + 2
                elseif d == c or d == '\n' then
                    break
                else
                    j = j + 1
                end
            end
            i = j + 1
        elseif c:find('^[%a_]') then
            local word = code:match('^[%w_]+', i)
            local e = i + #word - 1
            if word == 'do' or word == 'repeat' then
                cut(e, ins)
            elseif word == 'goto' then
                cut(i - 1, ins)
            elseif word == 'function' then
                wantParen = true
            end
            i = e + 1
        elseif c:find('^%d') then
            i = i + #code:match('^[%w_%.]+', i)
        elseif c == '(' and wantParen then
            wantParen, inParams = false, true
            i = i + 1
        elseif c == ')' and inParams then
            inParams = false
            cut(i, ins)
            i = i + 1
        else
            i = i + 1
        end
    end
    out[#out + 1] = code:sub(pos)
    return table.concat(out)
end

-- Which limiter governs each coroutine (weak keys: dead coroutines drop out).
local limiterOf = setmetatable({}, { __mode = 'k' })

-- Bumped once per frame by its own thread. Lua runs one thread at a time per resource, so while chunk code runs
-- without yielding this number cannot change: a change means the thread yielded since the last check.
local heartbeat = 0
CreateThread(function()
    while true do
        heartbeat = heartbeat + 1
        Wait(0)
    end
end)

-- kind 'chunk': the exec chunk itself, stopped timeoutMs after it started.
-- kind 'thread': anything else running chunk code; stopped after THREAD_SLICE_MS without yielding.
local function newLimiter(kind, timeoutMs)
    local now = GetGameTimer()
    local L = {
        killed = false, ticks = 0, sliceTicks = 0, beat = heartbeat, sliceStart = now, memBase = collectgarbage('count'),
    }
    if kind == 'chunk' then
        L.deadline = now + timeoutMs
        L.maxTicks = timeoutMs * TICKS_PER_MS
        L.msg = ('exec stopped: ran past timeoutMs (%d ms). Use Wait() in long loops or a larger timeoutMs'):format(timeoutMs)
    else
        L.msg = ('exec code stopped: ran %d ms without Wait()'):format(THREAD_SLICE_MS)
    end
    return L
end

local function check(L)
    local now = GetGameTimer()
    if heartbeat ~= L.beat then
        L.beat, L.sliceStart, L.sliceTicks = heartbeat, now, 0
    end
    local over
    if L.deadline then
        over = now > L.deadline or L.ticks > L.maxTicks
    else
        over = now - L.sliceStart > THREAD_SLICE_MS or L.sliceTicks > THREAD_SLICE_MS * TICKS_PER_MS
    end
    if not over and collectgarbage('count') - L.memBase > MEM_LIMIT_KB then
        L.msg = 'exec stopped: Lua memory grew by more than 256 MiB'
        over = true
    end
    if over then L.killed = true end
end

-- The tick every instrumented loop and function calls.
local function tick()
    local co = coRunning()
    local L = limiterOf[co]
    if not L then
        L = newLimiter('thread')
        limiterOf[co] = L
    end
    if L.killed then error(L.msg, 0) end
    local t = L.ticks + 1
    L.ticks = t
    L.sliceTicks = L.sliceTicks + 1
    if t % CHECK_EVERY == 0 then
        check(L)
        if L.killed then error(L.msg, 0) end
    end
end

-- A pcall inside the chunk must not swallow the stop: once the limiter fired, the error goes on up.
local function passStop(packed)
    local L = limiterOf[coRunning()]
    if L and L.killed then error(L.msg, 0) end
    return unpack(packed, 1, packed.n)
end

-- Runs f under a fresh thread limiter (CreateThread / SetTimeout from exec), and clears it afterwards.
local function limitedThread(f)
    if type(f) ~= 'function' then return f end
    return function(...)
        local co = coRunning()
        limiterOf[co] = newLimiter('thread')
        local r = table.pack(rawPcall(f, ...))
        limiterOf[co] = nil
        if not r[1] then error(r[2], 0) end
        return unpack(r, 2, r.n)
    end
end

-- A new random name for the tick parameter on every compile. Tracebacks show it, so a fixed name could be shadowed
-- by a later chunk (`local <name> = function() end`). The name mixes a counter, a fresh heap address and the clock,
-- so a chunk cannot predict it even after reseeding math.random.
local tickSerial = 0
local function tickName()
    tickSerial = tickSerial + 1
    local addr = tonumber(tostring({}):match('(%x+)$') or '0', 16) or 0
    local mix = (addr ~ (GetGameTimer() << 24) ~ math.random(0, 0x7fffffff)) & 0x7fffffffffff
    return ('__mcp_tick_%x_%x'):format(tickSerial, mix)
end

-- Compiles instrumented code: the tick is handed in as an upvalue of a wrapper function, so the chunk's own `...`
-- and line numbers stay as they were.
local function compileLimited(code, chunkname, env)
    local T = tickName()
    local src = 'return function(' .. T .. ') return function(...) ' .. U.instrument(code, T) .. '\nend end'
    local factory, err = rawLoad(src, chunkname, 't', env)
    if not factory then return nil, err end
    local ok, fn = rawPcall(factory)
    if not ok then return nil, fn end
    return fn(tick)
end

-- FiveM clients have no os library at all, so this returns nil there.
local function safeOs()
    local real = rawget(_G, 'os')
    if type(real) ~= 'table' then return nil end
    return { time = real.time, clock = real.clock, date = real.date, difftime = real.difftime }
end

local function readOnly(t, base)
    return setmetatable(t, {
        __index = base,
        __metatable = false,
        __newindex = function() error('this table is read-only inside exec', 2) end,
    })
end

-- Wrappers that keep exec away from secrets, config and the bridge itself (when mcp_bridge_allow_os is off).
local function policyWrappers(env)
    local bridge = GetCurrentResourceName()
    local function refuse(what) error(what .. ' is refused inside exec (set mcp_bridge_allow_os to lift the sandbox)', 3) end
    if ExecuteCommand then
        env.ExecuteCommand = function(cmd)
            if U.guardCommand(cmd, bridge) then
                refuse('ExecuteCommand with a config, ACL, secret or bridge lifecycle command')
            end
            return ExecuteCommand(cmd)
        end
    end
    for _, name in ipairs({ 'GetConvar', 'GetConvarInt', 'GetConvarBool', 'GetConvarFloat' }) do
        local real = _G[name]
        if real then
            env[name] = function(cv, default, ...)
                if U.secretConvarName(cv) then
                    if name == 'GetConvar' then return default == nil and '' or default end
                    return default
                end
                return real(cv, default, ...)
            end
        end
    end
    for _, name in ipairs({ 'SetConvar', 'SetConvarReplicated', 'SetConvarServerInfo' }) do
        local real = _G[name]
        if real then
            env[name] = function(cv, ...)
                if U.convarWriteRefused(cv) then refuse(name .. '("' .. tostring(cv):sub(1, 64) .. '")') end
                return real(cv, ...)
            end
        end
    end
    if LoadResourceFile then
        env.LoadResourceFile = function(res, path)
            if not U.resourcePathAllowed(path) then refuse('LoadResourceFile outside the resource folder') end
            return LoadResourceFile(res, path)
        end
    end
end

-- Compile and run a code string with a capturing print.
-- Tries "return <code>" first so expressions yield a value.
-- Call as runChunk(code, cb) or runChunk(code, opts, cb); opts = {allowOs=bool, timeoutMs=n}. allowOs is honoured on
-- the server only. timeoutMs (default 5000) bounds how long the chunk may run; threads it starts may run at most
-- THREAD_SLICE_MS without yielding.
-- cb receives one payload table:
--   {ok=true, results=[...], prints=[...], durationMs=n}
--   {ok=false, error='compile_error'|'lua_error', message=..., traceback=...}
-- Runs inside its own thread, so the chunk may call Wait().
function U.runChunk(code, a, b)
    local cb, opts
    if type(a) == 'function' then cb, opts = a, b else opts, cb = a, b end
    local allowOs = type(opts) == 'table' and opts.allowOs == true and IsDuplicityVersion()
    local timeoutMs = math.floor(tonumber(type(opts) == 'table' and opts.timeoutMs) or 5000)
    if timeoutMs < 100 then timeoutMs = 100 elseif timeoutMs > 30000 then timeoutMs = 30000 end

    local blocked = {}
    if not allowOs then
        for _, name in ipairs(BLOCKED_NAMES) do blocked[name] = true end
        for _, name in ipairs(POLICY_BLOCKED) do blocked[name] = true end
    end

    local prints = {}
    -- Chunks run in mcp_bridge's Lua state, so other resources' globals are not visible. QBCore is offered lazily.
    -- Plain assignments stay in the per-call env. `_G` is a proxy: reads follow the same rules as the env, and
    -- `_G.x = v` keeps a value across calls but cannot replace anything the bridge itself defined (os, json, McpUtil...).
    local env, gproxy
    gproxy = setmetatable({}, {
        __metatable = false,
        __index = function(_, k) return env[k] end,
        __newindex = function(_, k, v)
            if type(k) ~= 'string' or blocked[k] or BLOCKED_SET[k] or k == 'os' or k == '_G' or k == '_ENV' then
                error('cannot assign _G.' .. tostring(k) .. ' from exec', 2)
            end
            if _G[k] ~= nil and not PERSISTED[k] then
                error('cannot replace bridge global ' .. k .. ' from exec (pick another name)', 2)
            end
            PERSISTED[k] = true
            rawset(_G, k, v)
        end,
    })
    env = setmetatable({}, {
        __metatable = false,
        __index = function(t, k)
            if k == '_G' then return gproxy end
            if k == '_ENV' then return env end
            if blocked[k] then return nil end
            if k == 'os' and not allowOs then
                local o = safeOs()
                rawset(t, k, o)
                return o
            end
            local v = _G[k]
            if v == nil and IsDuplicityVersion() and k == 'QBCore' and GetResourceState('qb-core') == 'started' then
                local ok, core = rawPcall(function() return exports['qb-core']:GetCoreObject() end)
                if ok and core then
                    rawset(t, k, core)
                    return core
                end
            end
            if v == nil and IsDuplicityVersion() and k == 'ESX' and GetResourceState('es_extended') == 'started' then
                local ok, core = rawPcall(function() return exports.es_extended:getSharedObject() end)
                if ok and core then
                    rawset(t, k, core)
                    return core
                end
            end
            return v
        end,
    })
    env.print = function(...)
        local n = select('#', ...)
        local parts = {}
        for i = 1, n do
            parts[i] = tostring((select(i, ...)))
        end
        local line = table.concat(parts, '\t')
        prints[#prints + 1] = line
        print('[mcp_exec] ' .. line)
    end
    -- load stays inside the sandbox: text chunks only, the sandbox env unless one is given, and the same limits.
    env.load = function(chunk, chunkname, _, e)
        if e == nil then e = env end
        if type(chunk) == 'function' then
            local parts = {}
            for _ = 1, 100000 do
                local p = chunk()
                if p == nil or p == '' then break end
                parts[#parts + 1] = tostring(p)
            end
            chunk = table.concat(parts)
        end
        if type(chunk) ~= 'string' then return nil, 'load: chunk must be a string' end
        return compileLimited(chunk, chunkname or '=(load)', e)
    end
    -- Limits follow the chunk into pcall, coroutines and the threads it starts.
    env.pcall = function(f, ...) return passStop(table.pack(rawPcall(f, ...))) end
    env.xpcall = function(f, h, ...) return passStop(table.pack(rawXpcall(f, h, ...))) end
    env.coroutine = readOnly({
        create = function(f)
            local co = coCreate(f)
            limiterOf[co] = limiterOf[coRunning()]
            return co
        end,
        resume = function(co, ...) return passStop(table.pack(coResume(co, ...))) end,
        wrap = function(f)
            local co = env.coroutine.create(f)
            return function(...)
                local r = table.pack(coResume(co, ...))
                passStop(r)
                if not r[1] then error(r[2], 0) end
                return unpack(r, 2, r.n)
            end
        end,
    }, coroutine)
    env.CreateThread = function(f) return CreateThread(limitedThread(f)) end
    env.SetTimeout = function(ms, f) return SetTimeout(ms, limitedThread(f)) end
    if CreateThreadNow then env.CreateThreadNow = function(f) return CreateThreadNow(limitedThread(f)) end end
    if type(Citizen) == 'table' then
        -- InvokeNative calls any native by hash, which would get around every wrapper here.
        local hidden = allowOs and {} or { InvokeNative = true, InvokeNative2 = true }
        local own = {
            CreateThread = env.CreateThread,
            SetTimeout = env.SetTimeout,
            CreateThreadNow = Citizen.CreateThreadNow and function(f) return Citizen.CreateThreadNow(limitedThread(f)) end,
        }
        env.Citizen = setmetatable({}, {
            __metatable = false,
            __index = function(_, k)
                if hidden[k] then return nil end
                local v = own[k]
                if v ~= nil then return v end
                return Citizen[k]
            end,
            __newindex = function() error('Citizen is read-only inside exec', 2) end,
        })
    end
    if not allowOs then policyWrappers(env) end

    local fn, cerr = compileLimited('return ' .. code, '=mcp_exec', env)
    if not fn then
        fn, cerr = compileLimited(code, '=mcp_exec', env)
    end
    if not fn then
        cb({ ok = false, error = 'compile_error', message = tostring(cerr) })
        return
    end

    CreateThread(function()
        local t0 = GetGameTimer()
        local co = coRunning()
        limiterOf[co] = newLimiter('chunk', timeoutMs)
        local packed = table.pack(rawXpcall(fn, traceback))
        limiterOf[co] = nil
        local dur = GetGameTimer() - t0
        if packed[1] then
            local last = packed.n
            while last >= 2 and packed[last] == nil do
                last = last - 1
            end
            local results = {}
            for i = 2, last do
                local s = U.toSafe(packed[i])
                if s == nil then s = '<nil>' end
                results[#results + 1] = s
            end
            cb({ ok = true, results = results, prints = prints, durationMs = dur })
        else
            local tb = tostring(packed[2])
            cb({
                ok = false,
                error = 'lua_error',
                message = tb:match('^[^\n]*') or tb,
                traceback = tb,
                prints = prints,
                durationMs = dur,
            })
        end
    end)
end

-- Run mcp_tests export of a resource on the current side.
-- Returns results (array), or nil + reason ('resource_not_started' | 'no_tests' | message).
function U.collectTests(resource)
    if GetResourceState(resource) ~= 'started' then
        return nil, 'resource_not_started'
    end
    local ok, res = pcall(function()
        return exports[resource]:mcp_tests()
    end)
    if not ok then
        local msg = tostring(res)
        if msg:find('No such export', 1, true) then
            return nil, 'no_tests'
        end
        return nil, msg
    end
    if type(res) ~= 'table' or #res == 0 then
        return nil, 'no_tests'
    end
    return res, nil
end
