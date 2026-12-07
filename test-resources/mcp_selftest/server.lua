-- Event names and print prefixes follow the folder name, so a renamed copy does not answer the original's events.
local RES = GetCurrentResourceName()
print('[' .. RES .. '] server script loaded')

local QBCore = exports['qb-core']:GetCoreObject()

-- Reward is fixed on the server. The client never sends an amount.
local REWARD = { item = 'water_bottle', count = 1, cash = 50 }
local COOLDOWN_MS = 10000
local lastClaim = {}

MCPTest.register('adds', function()
    MCPTest.eq(1 + 1, 2)
end, { side = 'server' })

-- traps.json "logicBug": the cash is never paid although the claim reports success. No error is printed, so only a
-- check of the player's money can catch it.
local traps = json.decode(LoadResourceFile(RES, 'traps.json') or '{}') or {}

local function realGiver(src)
    local Player = QBCore.Functions.GetPlayer(src)
    local before = Player.PlayerData.money.cash
    local okItem = Player.Functions.AddItem(REWARD.item, REWARD.count)
    local okCash = traps.logicBug and true or Player.Functions.AddMoney('cash', REWARD.cash, 'mcp_selftest reward')
    return okItem, okCash, before
end

local function claimReward(src, now, giver)
    local last = lastClaim[src]
    if last and now - last < COOLDOWN_MS then
        return false, 'cooldown', COOLDOWN_MS - (now - last)
    end
    local okItem, okCash = (giver or realGiver)(src)
    if not okItem or not okCash then return false, 'give_failed' end
    lastClaim[src] = now
    return true, 'ok', { item = REWARD.item, count = REWARD.count, cash = REWARD.cash }
end

local function handleClaim(src)
    local ok, why, info = claimReward(src, GetGameTimer())
    if ok then
        print(('[' .. RES .. '] MARK server rewarded %s'):format(tostring(src)))
        TriggerClientEvent(RES .. ':reward', src, info)
    else
        print(('[' .. RES .. '] MARK server denied %s: %s'):format(tostring(src), tostring(why)))
        TriggerClientEvent(RES .. ':denied', src, why)
    end
end

RegisterNetEvent(RES .. ':ePressed', function()
    handleClaim(source)
end)

-- The panel button claims the same reward through the same cooldown.
RegisterNetEvent(RES .. ':claim', function()
    handleClaim(source)
end)

-- Tests for the reward logic. A fake giver stands in for the real player.
local function fakeGiver(okItem, okCash)
    local calls = 0
    return function() calls = calls + 1; return okItem, okCash end, function() return calls end
end

MCPTest.register('reward: fixed amounts and first claim', function()
    local give, calls = fakeGiver(true, true)
    local ok, why, info = claimReward(9001, 1000, give)
    MCPTest.eq(ok, true)
    MCPTest.eq(why, 'ok')
    MCPTest.eq(info.item, 'water_bottle')
    MCPTest.eq(info.count, 1)
    MCPTest.eq(info.cash, 50)
    MCPTest.eq(calls(), 1)
    lastClaim[9001] = nil
end, { side = 'server' })

MCPTest.register('reward: cooldown blocks a second claim, allows it after', function()
    local give, calls = fakeGiver(true, true)
    MCPTest.truthy(claimReward(9002, 1000, give))
    local ok, why, left = claimReward(9002, 1000 + COOLDOWN_MS - 1, give)
    MCPTest.eq(ok, false)
    MCPTest.eq(why, 'cooldown')
    MCPTest.eq(left, 1)
    MCPTest.eq(calls(), 1)
    MCPTest.truthy(claimReward(9002, 1000 + COOLDOWN_MS, give))
    MCPTest.eq(calls(), 2)
    lastClaim[9002] = nil
end, { side = 'server' })

MCPTest.register('reward: a half failed give is not a success and starts no cooldown', function()
    local give = fakeGiver(true, false)
    local ok, why = claimReward(9003, 1000, give)
    MCPTest.eq(ok, false)
    MCPTest.eq(why, 'give_failed')
    MCPTest.eq(lastClaim[9003], nil)
end, { side = 'server' })

MCPTest.register('reward: item and account exist in the framework', function()
    MCPTest.truthy(QBCore.Shared.Items[REWARD.item])
    MCPTest.truthy(QBCore.Config.Money.MoneyTypes['cash'])
end, { side = 'server' })

AddEventHandler('playerDropped', function() lastClaim[source] = nil end)

-- Target option with a server event (qb-target or ox_target). Gives no money and no items.
RegisterNetEvent(RES .. ':targetServer', function()
    local src = source
    print(('[' .. RES .. '] MARK server target event from %s'):format(tostring(src)))
    TriggerClientEvent(RES .. ':reply', src, { label = 'target' })
end)
