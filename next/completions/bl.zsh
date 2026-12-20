#compdef bl
# zsh completion for bl (F-171 D5, Decision A1; F-223).
#
# The candidates come from `bl-complete`, which must be on PATH. zsh shows each one with its
# description through `_describe`.
#
# Install: add this line to ~/.zshrc, after compinit:
#   eval "$(bl-complete --shell zsh)"
#
# Or install this file by hand, either way:
#   - Link it as `_bl` into a directory on fpath, before compinit runs in ~/.zshrc:
#       ln -s /path/to/bl/next/completions/bl.zsh ~/.zsh/completions/_bl
#       fpath=(~/.zsh/completions $fpath)
#   - Or source it from ~/.zshrc after compinit:
#       source /path/to/bl/next/completions/bl.zsh

# Passes the `word:description` lines of `bl-complete --describe` to `_describe`. It gives
# `bl-complete` the words after the program name up to the current word; the quotes and `@`
# keep an empty current word as an empty last argument.
_bl_complete() {
  local -a candidates
  candidates=(${(f)"$(bl-complete --describe -- "${(@)words[2,CURRENT]}" 2>/dev/null)"})
  _describe 'bl' candidates
}

# Loaded from fpath, the file is the body of the function `_bl`: complete now.
# Sourced or given to `eval`, it registers `_bl_complete` for bl.
if [[ $zsh_eval_context[-1] == loadautofunc ]]; then
  _bl_complete "$@"
else
  compdef _bl_complete bl
fi
