#compdef bl-next
# zsh completion for bl-next (F-171 D5, Decision A1).
#
# The candidates come from `bl-complete`, which must be on PATH. zsh shows each one with its
# description through `_describe`.
#
# Install, either way:
#   - Link it as `_bl-next` into a directory on fpath, before compinit runs in ~/.zshrc:
#       ln -s /path/to/bl/next/completions/bl-next.zsh ~/.zsh/completions/_bl-next
#       fpath=(~/.zsh/completions $fpath)
#   - Or source it from ~/.zshrc after compinit:
#       source /path/to/bl/next/completions/bl-next.zsh

# Passes the `word:description` lines of `bl-complete --describe` to `_describe`. It gives
# `bl-complete` the words after the program name up to the current word; the quotes and `@`
# keep an empty current word as an empty last argument.
_bl_next() {
  local -a candidates
  candidates=(${(f)"$(bl-complete --describe -- "${(@)words[2,CURRENT]}" 2>/dev/null)"})
  _describe 'bl-next' candidates
}

# Loaded from fpath, the file is the body of the function `_bl-next`: complete now.
# Sourced, it registers `_bl_next` for bl-next.
if [[ $zsh_eval_context[-1] == loadautofunc ]]; then
  _bl_next "$@"
else
  compdef _bl_next bl-next
fi
