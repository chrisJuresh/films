-- Loaded into mpv by the desktop app. Creates the MARKER file when the film
-- plays to its end, which mpv itself records nowhere.
local files, position, duration = 0, 0, 0

local function set_finished(finished)
    if files ~= 1 then return end -- something else opened in the same window
    if not finished then
        os.remove(MARKER)
    elseif duration > 0 and position > duration * 0.95 then -- a dropped stream also "ends"
        local file = io.open(MARKER, "w")
        if file then file:close() end
    end
end

mp.register_event("start-file", function() files = files + 1 end)
mp.register_event("end-file", function(event)
    if event.reason == "eof" then set_finished(true) end
end)
mp.observe_property("time-pos", "number", function(_, value)
    if value and files == 1 then
        position = value
        duration = mp.get_property_number("duration", duration)
    end
end)
-- With --keep-open the file never "ends"; it stops here, and can be rewound.
mp.observe_property("eof-reached", "bool", function(_, value)
    if value ~= nil then set_finished(value) end
end)
