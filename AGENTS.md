# Dotfiles Repository

## Stow

When adding files intended to be deployed by Stow, stow the relevant package in
the current environment and verify the links. Check the applicable install
script (`install/docker.zsh` or `install/mac_os.zsh`) and add the package's
stow step if it is missing; do not duplicate an existing step. Check for
conflicts before stowing, and never use `--adopt` without explicit approval.
Keep `bin` unfolded with `stow --verbose --no-folding --restow bin` because
installers write to `~/.local/bin`.
