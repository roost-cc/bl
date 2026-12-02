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
#
# Bash splits COMP_WORDS at each COMP_WORDBREAKS character, so `--after=S-` arrives as the
# words `--after`, `=` and `S-`. The function joins a word to the one before it when COMP_LINE
# has no space between them, and gives `bl-complete` the joined words. Readline replaces only
# the part of the current word after the break, so the function removes the part before it,
# `--after=`, from each candidate.
_bl_next() {
  local line rest=$COMP_LINE trimmed word i n=0 cur strip
  local -a words
  COMPREPLY=()
  for ((i = 0; i <= COMP_CWORD; i++)); do
    word=${COMP_WORDS[i]}
    trimmed=${rest#"${rest%%[![:space:]]*}"}
    if ((i > 0)) && [[ $trimmed == "$rest" ]]; then
      words[n - 1]+=$word
    else
      words[n]=$word
      n=$((n + 1))
    fi
    rest=${trimmed#"$word"}
  done
  cur=${COMP_WORDS[COMP_CWORD]}
  # A current word that is only the break character, such as `=`, leaves readline nothing to replace.
  [[ ${#cur} == 1 && $COMP_WORDBREAKS == *"$cur"* ]] && cur=
  strip=${words[n - 1]%"$cur"}
  while IFS= read -r line; do
    COMPREPLY+=("${line#"$strip"}")
  done < <(bl-complete -- "${words[@]:1}" 2>/dev/null)
}

complete -F _bl_next bl-next
