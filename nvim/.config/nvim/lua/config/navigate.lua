-- ctrl-h/j/k/l across nvim splits and the panes around nvim. Rex passes these
-- keys through to nvim (see `rex/.config/rex/init.lua`), so nvim has to hand
-- focus back at the edge. Inside tmux, nvim-tmux-navigation does the same job.
local M = {}

local tmux_functions = {
  h = "NvimTmuxNavigateLeft",
  j = "NvimTmuxNavigateDown",
  k = "NvimTmuxNavigateUp",
  l = "NvimTmuxNavigateRight",
}
local rex_directions = { h = "left", j = "down", k = "up", l = "right" }

-- Stay put when the pane is zoomed, like `disable_when_zoomed` in tmux.
local rex_focus = [[
  local view = rex.session.view{}
  for _, window in ipairs(view.windows) do
    if window.window_id == view.active_window_id and not window.zoomed_block_id then
      rex.session.focus_direction{ direction = rex.args.direction }
    end
  end
]]

function M.go(key)
  if vim.env.TMUX then
    require("nvim-tmux-navigation")[tmux_functions[key]]()
    return
  end
  local before = vim.api.nvim_get_current_win()
  vim.cmd.wincmd(key)
  if vim.api.nvim_get_current_win() == before and vim.env.REX_BLOCK then
    vim.system({ "rex", "do", "-e", rex_focus, "direction=" .. rex_directions[key] })
  end
end

return M
