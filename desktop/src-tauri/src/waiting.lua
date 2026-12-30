-- Loaded into mpv by the desktop app, for a film that is still arriving. Holds it at the
-- start, after a skip and when it runs out, until the rest should play without stopping.
-- The app works out when that is: we write where we are to ASK, and it writes to ANSWER.
local question, asking, asked_at = 1, true, mp.get_time()
local shown = false                    -- the picture at this place is there
local holding, was_paused = false, false
local played_anyway = -math.huge       -- when the viewer last chose not to wait

local function ask()
    question, asking, asked_at = question + 1, true, mp.get_time()
end

local function hold()
    if holding then return end
    holding, was_paused = true, mp.get_property_bool("pause")
    mp.set_property_bool("pause", true)
end

local function go_on()
    asking = false
    if not holding then return end
    holding = false
    mp.osd_message("")
    if not was_paused then mp.set_property_bool("pause", false) end
end

local function read_answer()
    local file = io.open(ANSWER)
    if not file then return end
    local number, word, text = file:read("*a"):match("^(%d+) (%a+)\n(.*)$")
    file:close()
    if tonumber(number) == question then return word, text end
end

local function check()
    if not asking then return end
    local time, length = mp.get_property_number("time-pos", 0), mp.get_property_number("duration", 0)
    local here = shown and not mp.get_property_bool("seeking")
    if here and length <= 0 then return go_on() end -- nothing to go by
    local file = io.open(ASK, "w")
    if not file then return end
    file:write(string.format("%d %.3f %.3f\n", question, time, length))
    file:close()

    local word, text = read_answer()
    if word == "play" and here then
        go_on()
    elseif word == "wait" then
        hold()
        -- Most skips take less than this, so nothing flashes by.
        if mp.get_time() - asked_at > 0.8 then mp.osd_message(text, 1) end
    end
end

hold()
local timer = mp.add_periodic_timer(0.1, check)

mp.observe_property("pause", "bool", function(_, paused)
    if holding and not paused then -- not by us: they pressed play
        holding, asking, played_anyway = false, false, mp.get_time()
        mp.osd_message("")
    end
end)
mp.register_event("seek", function()
    shown = false
    ask()
    check()
end)
mp.register_event("playback-restart", function()
    shown = true
    question = question + 1 -- the last answer may have been about the place before
    check()
end)
mp.observe_property("paused-for-cache", "bool", function(_, ran_out)
    if ran_out and shown and not asking and mp.get_time() - played_anyway > 5 then ask() end
end)
mp.register_event("end-file", function() -- anything else opened in this window isn't ours
    go_on()
    timer:kill()
    ask = function() end
end)
