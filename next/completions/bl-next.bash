# bash completion for bl-next (F-171 D5, Decision A1).
#
# The candidates come from `bl-complete`, which must be on PATH. This script runs in
# bash 3.2 (macOS), so it uses no `mapfile`.
#
# Install: source this file from ~/.bashrc:
#   source /path/to/bl/next/completions/bl-next.bash
# or copy it to the bash-completion directory as `bl-next`:
#   cp /path/to/bl/next/completions/bl-next.bash ~/.local/share/bash-completion/completions/bl-next

# Puts the candidates of `bl-complete` in COMPREPLY, one per line of its output. It gives
# `bl-complete` the words after the program name up to the current word, which is empty
# when the cursor follows a space.
_bl_next() {
  local line
  COMPREPLY=()
  while IFS= read -r line; do
    COMPREPLY+=("$line")
  done < <(bl-complete -- "${COMP_WORDS[@]:1:COMP_CWORD}" 2>/dev/null)
}

complete -F _bl_next bl-next
