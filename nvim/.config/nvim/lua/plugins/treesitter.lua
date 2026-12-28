-- nvim-treesitter `main` branch (the rewrite). The old `master` API
-- (`nvim-treesitter.configs`, `query_predicates`, modules like highlight /
-- incremental_selection / textobjects in opts) no longer exists.
-- https://github.com/nvim-treesitter/nvim-treesitter/tree/main
--
-- Requires the `tree-sitter` CLI to build parsers: `brew install tree-sitter-cli`

local parsers = {
  "bash",
  "c",
  "css",
  "clojure",
  "csv",
  "diff",
  "embedded_template",
  "git_config",
  "gitcommit",
  "gitignore",
  "go",
  "gomod",
  "gosum",
  "gowork",
  "html",
  "javascript",
  "jsdoc",
  "json",
  "lua",
  "luadoc",
  "luap",
  "markdown",
  "markdown_inline",
  "python",
  "query",
  "regex",
  "ruby",
  "scss",
  "sql",
  "ssh_config",
  "toml",
  "tsx",
  "typescript",
  "vim",
  "vimdoc",
  "xml",
  "yaml",
}

-- Filetypes that should keep vim regex syntax on top of treesitter highlighting
local additional_regex_highlighting = { ruby = true }

return {
  {
    "nvim-treesitter/nvim-treesitter",
    branch = "main",
    lazy = false, -- main branch does not support lazy-loading
    build = ":TSUpdate",
    config = function()
      local ts = require("nvim-treesitter")
      ts.setup()

      -- Install missing parsers (async; no-op if already installed)
      local installed = ts.get_installed()
      local missing = vim.tbl_filter(function(lang)
        return not vim.list_contains(installed, lang)
      end, parsers)
      if #missing > 0 then
        if vim.fn.executable("tree-sitter") == 1 then
          ts.install(missing)
        else
          vim.notify_once(
            "tree-sitter CLI not found; cannot install parsers. Run: brew install tree-sitter-cli",
            vim.log.levels.WARN
          )
        end
      end

      -- Highlighting (replaces `highlight = { enable = true }`)
      vim.api.nvim_create_autocmd("FileType", {
        group = vim.api.nvim_create_augroup("user_treesitter", { clear = true }),
        callback = function(args)
          local lang = vim.treesitter.language.get_lang(args.match)
          if not lang or not pcall(vim.treesitter.start, args.buf, lang) then
            return
          end
          if additional_regex_highlighting[args.match] then
            vim.bo[args.buf].syntax = "on"
          end
        end,
      })

      -- Incremental selection (module removed; use Neovim's built-in `an` / `in`)
      vim.keymap.set("n", "<C-space>", "van", { remap = true, desc = "Increment selection" })
      vim.keymap.set("x", "<C-space>", "an", { remap = true, desc = "Increment selection" })
      vim.keymap.set("x", "<bs>", "in", { remap = true, desc = "Decrement selection" })
    end,
  },

  {
    "nvim-treesitter/nvim-treesitter-textobjects",
    branch = "main",
    dependencies = { "nvim-treesitter/nvim-treesitter" },
    event = "VeryLazy",
    config = function()
      require("nvim-treesitter-textobjects").setup({
        move = { set_jumps = true },
      })

      local swap = require("nvim-treesitter-textobjects.swap")
      vim.keymap.set("n", ">e", function()
        swap.swap_next("@parameter.inner")
      end, { desc = "Swap with next parameter" })
      vim.keymap.set("n", "<e", function()
        swap.swap_previous("@parameter.inner")
      end, { desc = "Swap with previous parameter" })
    end,
  },

  -- Show context of the current function
  {
    "nvim-treesitter/nvim-treesitter-context",
    enabled = true,
    opts = { mode = "cursor", max_lines = 3 },
    keys = {
      {
        "<leader>ut",
        function()
          local tsc = require("treesitter-context")
          tsc.toggle()
          vim.notify(
            "Treesitter Context " .. (tsc.enabled() and "enabled" or "disabled"),
            vim.log.levels.INFO,
            { title = "Option" }
          )
        end,
        desc = "Toggle Treesitter Context",
      },
    },
  },

  -- Automatically add closing tags for HTML and JSX
  {
    "windwp/nvim-ts-autotag",
    opts = {},
  },
}
