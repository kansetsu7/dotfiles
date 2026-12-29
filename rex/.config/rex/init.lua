local terminal = "com.superlogical.terminal"
local directions = { h = "left", j = "down", k = "up", l = "right" }

-- Programs that get ctrl+h/j/k/l themselves. nvim hands focus back to Rex at
-- the edge of its own splits (see nvim's `config/navigate.lua`). `docker` and
-- `ssh` are here because the pane can't see what runs at the other end.
local passthrough = {
  nvim = true, vim = true, vi = true, view = true, vimdiff = true,
  fzf = true, tmux = true, docker = true, ssh = true,
}

local function handles_keys_itself()
  local process = rex.block.call(terminal, "process", {})
  local foreground = process and process.foreground
  -- In `something | fzf` the first program is gone, so nothing is reported.
  if not foreground then
    return true
  end
  for _, program in pairs({ foreground.name, foreground.argv0 }) do
    if passthrough[program:match("[^/]+$")] then
      return true
    end
  end
  -- fzf run by a zsh widget (ctrl-r) is reported as zsh. Unlike a prompt, it
  -- turns terminal signals off.
  if foreground.name == "zsh" then
    local input = rex.block.call(terminal, "input_mode", {})
    return input ~= nil and input.signals == false
  end
  return false
end

for key, direction in pairs(directions) do
  rex.bind("ctrl+" .. key, function()
    if handles_keys_itself() then
      return false
    end
    rex.session.focus_direction{ direction = direction }
    return true
  end)
end

for _, direction in ipairs({ "left", "right", "up", "down" }) do
  rex.bind("ctrl+cmd+" .. direction, "pane.resize", { direction = direction })
end
rex.bind("ctrl+cmd+=", "pane.balance")
