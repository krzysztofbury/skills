# shellcheck shell=bash
# shellcheck disable=SC2034  # Globals set here are read by the hooks that source this file.
#
# Best-effort lexer and path classifier shared by the Claude Code PreToolUse
# Bash hooks. It splits a command into simple-command segments and words with
# quotes removed. It is not a shell parser: words it cannot resolve statically
# (parameter expansion, command substitution, escapes, brace expansion) are
# flagged so recognized commands cannot use quiet-path exemptions. Dynamic
# executable names, scripts and unrecognized commands are not covered. This
# detector is not an enforcement boundary or a complete shell interpreter.
#
# Source it; it defines functions and CS_* globals only and runs nothing.

CS_WORDS=()       # word text, quotes removed
CS_FLAGS=()       # per word: "d" = dynamic (cannot be resolved), "g" = unquoted glob,
                  # "u" = unquoted expansion, "m" = NAME=$(mktemp ...)
CS_SEG=()         # per word: segment number
CS_START=()       # per segment: index of its first word
CS_END=()         # per segment: index after its last word
CS_PENDING=()     # command texts found inside substitutions, scanned afterwards
CS_PSEG=()        # per pending text: the segment number it was found in (-1 for the command)
CS_PARITH=()      # per pending text: true for the body of $(( )), where << is a shift
CS_SEP=()         # per segment number: what started it ("start", "sub", ";", newline, "&&", "||", "|", "|&", "&", "paren", "end")
CS_DEPTH=()       # per segment number: subshell depth; a substitution starts at 1
CS_ORIGIN=()      # per segment number: 0 for the command itself, k for its k-th substitution
CS_I=0            # index of the program word found by cs_invocation
CS_VIA=direct     # direct, wrapper (sudo, env, xargs, ...), or exec (docker exec, ssh, ...)
CS_WRAPPER=""     # program name of the wrapper, if any
CS_PRIV=false     # true when a privilege wrapper (sudo, doas, ...) precedes the program
CS_TEXT=""        # words of the current invocation joined by single spaces
CS_CWD=""
CS_CWD_OK=false   # false when the working directory is unknown or a cd was seen
CS__CD_SEEN=false
CS__UNCLOSED=false # a here-document delimiter never appeared
CS__CD_SEG=-1     # the segment of the cd that set CS_CWD, if any
CS__STATE_OK=false # no builtin in the command can change variables or the directory unseen
CS__DIR_OK=false  # no builtin in the command can change the directory unseen
CS__IFS=false     # the command sets or reads IFS as a word
CS_SID=""
CS_ROOTS=()       # physical disposable roots
CS__ROOTS_DONE=false
CS_TOP=""
CS__TOP_DONE=false

CS_WRAPPERS='sudo|doas|run0|pkexec|env|command|builtin|exec|nohup|time|nice|ionice|timeout|stdbuf|xargs|parallel|watch|flock|unbuffer|chronic|setsid|caffeinate|systemd-run|strace|ltrace|npx|bunx|aws-vault|op|doppler|infisical|dotenv|envchain|chamber|direnv|mise|asdf|devbox'
CS_EXEC_HOSTS='docker|podman|nerdctl|kubectl|oc|uv|poetry|pipenv|pdm|hatch|rye'
CS_PRIVILEGED='sudo|doas|run0|pkexec'
CS_ARTIFACT_NAMES='node_modules|dist|build|__pycache__|.pytest_cache|.ruff_cache|.mypy_cache|.tox|.nox|.coverage|htmlcov|coverage|.next|.nuxt|.turbo|.parcel-cache|.svelte-kit|target|.eggs|.hypothesis'

cs__rest=""; cs__w=""; cs__f=""; cs__in=false; cs__skip=false; cs__mk=false
cs__depth=0; cs__origin=0; cs__base=0; cs__arith=false
cs__heredoc=false; cs__hdmode=""; cs__quoted=false; cs__heredocs=()

cs__flush() {
  if [[ "$cs__in" == true ]]; then
    if [[ "$cs__heredoc" == true ]]; then
      [[ "$cs__f" == *d* ]] && cs__quoted=true
      cs__heredocs+=("$CS_NSEG|$cs__hdmode|$cs__quoted|$cs__w")
      cs__heredoc=false
    elif [[ "$cs__skip" == false ]]; then
      # m: NAME=$(mktemp ...), a variable holding a path mktemp just created.
      [[ "$cs__mk" == true && "$cs__w" =~ ^[A-Za-z_][A-Za-z0-9_]*=\$\(\.\.\.\)$ ]] && cs__f+=m
      CS_WORDS+=("$cs__w"); CS_FLAGS+=("$cs__f"); CS_SEG+=("$CS_NSEG")
    fi
    cs__skip=false
  fi
  cs__w=""; cs__f=""; cs__in=false; cs__quoted=false; cs__mk=false
}

cs__segment_end() {
  cs__flush
  cs__skip=false; cs__heredoc=false
  CS_NSEG=$((CS_NSEG + 1))
  CS_SEP[CS_NSEG]=$1; CS_DEPTH[CS_NSEG]=$cs__depth; CS_ORIGIN[CS_NSEG]=$cs__origin
}

# Consume the body of every here-document opened on the line just ended.
cs__heredoc_bodies() {
  local entry seg mode quoted delim line body found
  (( ${#cs__heredocs[@]} > 0 )) || return 0
  for entry in "${cs__heredocs[@]}"; do
    seg=${entry%%|*}; entry=${entry#*|}
    mode=${entry%%|*}; entry=${entry#*|}
    quoted=${entry%%|*}; delim=${entry#*|}
    body=""; found=false
    while [[ -n "$cs__rest" ]]; do
      if [[ "$cs__rest" == *$'\n'* ]]; then
        line=${cs__rest%%$'\n'*}; cs__rest=${cs__rest#*$'\n'}
      else
        line=$cs__rest; cs__rest=""
      fi
      [[ "$mode" == - ]] && line=${line#"${line%%[!$'\t']*}"}
      [[ "$line" == "$delim" ]] && { found=true; break; }
      body+=$line$'\n'
    done
    # A delimiter that never comes, as after an arithmetic shift (( x << 2 )),
    # would hide the rest of the command; fail closed instead.
    [[ "$found" == true ]] || return 1
    # An unquoted delimiter still expands substitutions inside the body.
    if [[ "$quoted" != true ]]; then cs__body_substitutions "$body" "$seg" || return 1; fi
  done
  cs__heredocs=()
}

# Queue the $( ) and backtick substitutions of an unquoted here-document body.
# Quotes and # are plain text there, so they cannot hide a substitution.
cs__body_substitutions() {
  local saved=$cs__rest saved_seg=$CS_NSEG c run='^[^\\$`]+'
  # The body belongs to the segment that opened the here-document.
  CS_NSEG=$2
  cs__rest=$1
  while [[ -n "$cs__rest" ]]; do
    if [[ "$cs__rest" =~ $run ]]; then cs__rest=${cs__rest:${#BASH_REMATCH[0]}}; continue; fi
    c=${cs__rest:0:1}; cs__rest=${cs__rest:1}
    case "$c" in
      \\) cs__rest=${cs__rest:1} ;;
      '$') [[ "${cs__rest:0:1}" != '(' ]] || { cs__rest=${cs__rest:1}; cs__substitution; } ;;
      '`') cs__backtick || { cs__rest=$saved; CS_NSEG=$saved_seg; return 1; } ;;
    esac
  done
  cs__rest=$saved; CS_NSEG=$saved_seg
}

# cs__arith_body TEXT: true when TEXT, the inside of $( ), is "( ... )" with
# the first parenthesis closing at the end, so $(( )) was arithmetic.
cs__arith_body() {
  local t=$1 i d=0
  [[ "$t" == '('*')' ]] || return 1
  for ((i = 0; i < ${#t}; i++)); do
    case "${t:i:1}" in
      '(') d=$((d + 1)) ;;
      ')') d=$((d - 1)); (( d > 0 || i == ${#t} - 1 )) || return 1 ;;
    esac
  done
}

# After "$(" or "<(": collect the text up to the matching ")" for a later scan.
# Here-document bodies are copied as text, so quotes or parentheses in them
# cannot end the substitution early.
cs__substitution() {
  local depth=1 inner="" c d line found arith=false run='^[^()'\''"\\<'$'\n'']+' dq='^([^"\\]|\\.)*"'
  local opener='^<(-?)[[:space:]]*('\''[^'\'']*'\''|"[^"]*"|[^][:space:];&|()<>'\''"]+)'
  local -a delims=()
  # In $(( )) a << is a shift, not a here-document.
  [[ "${cs__rest:0:1}" != '(' ]] || arith=true
  while [[ -n "$cs__rest" ]]; do
    if [[ "$cs__rest" =~ $run ]]; then
      inner+=${BASH_REMATCH[0]}; cs__rest=${cs__rest:${#BASH_REMATCH[0]}}
      continue
    fi
    c=${cs__rest:0:1}; cs__rest=${cs__rest:1}
    case "$c" in
      '<')
        inner+=$c
        if [[ "${cs__rest:0:2}" == '<<' ]]; then
          # A here-string, <<<word, has no body.
          inner+='<<'; cs__rest=${cs__rest:2}
        elif [[ "$arith" == false && "$cs__rest" =~ $opener ]]; then
          d=${BASH_REMATCH[2]}; d=${d//\'/}; d=${d//\"/}; d=${d//\\/}
          delims+=("${BASH_REMATCH[1]}|$d")
          inner+=${BASH_REMATCH[0]}; cs__rest=${cs__rest:${#BASH_REMATCH[0]}}
        fi
        ;;
      $'\n')
        inner+=$c
        for d in ${delims[@]+"${delims[@]}"}; do
          found=false
          while [[ -n "$cs__rest" ]]; do
            if [[ "$cs__rest" == *$'\n'* ]]; then
              line=${cs__rest%%$'\n'*}; cs__rest=${cs__rest#*$'\n'}
            else
              line=$cs__rest; cs__rest=""
            fi
            inner+=$line$'\n'
            [[ "${d%%|*}" == - ]] && line=${line#"${line%%[!$'\t']*}"}
            [[ "$line" == "${d#*|}" ]] && { found=true; break; }
          done
          [[ "$found" == true ]] || CS__UNCLOSED=true
        done
        delims=()
        ;;
      '(') depth=$((depth + 1)); inner+=$c ;;
      ')')
        depth=$((depth - 1))
        if (( depth == 0 )); then
          if [[ "$arith" == true && "$inner" == *[$'\n'\'\"\`#]* ]]; then
            # Bash may read this as a subshell, where quotes, # and lines
            # mean something else; ask rather than guess.
            CS__UNCLOSED=true
          elif [[ "$arith" == true ]] && ! cs__arith_body "$inner"; then
            # Not arithmetic after all: a subshell whose << went unchecked.
            arith=false
            [[ "$inner" != *'<<'* ]] || CS__UNCLOSED=true
          fi
          CS_PENDING+=("$inner"); CS_PSEG+=("$CS_NSEG"); CS_PARITH+=("$arith")
          return 0
        fi
        inner+=$c
        ;;
      "'")
        if [[ "$cs__rest" == *"'"* ]]; then
          inner+="'${cs__rest%%"'"*}'"; cs__rest=${cs__rest#*"'"}
        else
          inner+="'$cs__rest"; cs__rest=""
        fi
        ;;
      '"')
        if [[ "$cs__rest" =~ $dq ]]; then
          inner+="\"${BASH_REMATCH[0]}"; cs__rest=${cs__rest:${#BASH_REMATCH[0]}}
        else
          inner+="\"$cs__rest"; cs__rest=""
        fi
        ;;
      \\) inner+="\\${cs__rest:0:1}"; cs__rest=${cs__rest:1} ;;
    esac
  done
  CS_PENDING+=("$inner"); CS_PSEG+=("$CS_NSEG"); CS_PARITH+=("$arith")
}

# After a substitution: when the word so far is "NAME=" and the substitution
# only runs mktemp (not -u, which creates nothing), the word is marked "m".
cs__note_mktemp() {
  local before=$1 inner=${CS_PENDING[${#CS_PENDING[@]}-1]} w
  local -a words=()
  [[ "$before" =~ ^[A-Za-z_][A-Za-z0-9_]*=$ ]] || return 0
  [[ "$inner" =~ ^[[:space:]]*mktemp([[:space:]]+[A-Za-z0-9_./@%+,:=-]+)*[[:space:]]*$ ]] || return 0
  read -ra words <<< "$inner"
  for w in "${words[@]:1}"; do
    # GNU accepts abbreviations of --dry-run, such as --dry.
    [[ "$w" != --dr* && ! "$w" =~ ^-[A-Za-z]*u ]] || return 0
  done
  cs__mk=true
}

cs__backtick() {
  # shellcheck disable=SC2016  # A literal backtick pattern.
  local re='^([^`\\]|\\.)*`' match
  [[ "$cs__rest" =~ $re ]] || return 1
  match=${BASH_REMATCH[0]}
  CS_PENDING+=("${match%?}"); CS_PSEG+=("$CS_NSEG"); CS_PARITH+=(false)
  cs__rest=${cs__rest:${#match}}
}

cs__double_quote() {
  local c run='^[^"\\$`]+'
  while [[ -n "$cs__rest" ]]; do
    if [[ "$cs__rest" =~ $run ]]; then
      cs__w+=${BASH_REMATCH[0]}; cs__rest=${cs__rest:${#BASH_REMATCH[0]}}
      continue
    fi
    c=${cs__rest:0:1}; cs__rest=${cs__rest:1}
    case "$c" in
      '"') return 0 ;;
      \\)
        # Inside double quotes a backslash escapes only $ ` " \ and newline.
        case "${cs__rest:0:1}" in
          '$'|'`'|'"'|\\) cs__w+=${cs__rest:0:1}; cs__rest=${cs__rest:1} ;;
          $'\n') cs__rest=${cs__rest:1} ;;
          *) cs__w+=\\ ;;
        esac
        ;;
      '$')
        cs__f+=d
        if [[ "${cs__rest:0:1}" == '(' ]]; then
          local before=$cs__w
          cs__rest=${cs__rest:1}; cs__substitution; cs__note_mktemp "$before"; cs__w+="\$(...)"
        else
          cs__w+='$'
        fi
        ;;
      '`') cs__f+=d; cs__backtick || return 1; cs__w+="\`...\`" ;;
    esac
  done
  return 1
}

# Consume the rest of a redirection operator; the next word is its target.
cs__redirect() {
  local first=$1
  if [[ "$first" == '<' ]]; then
    if [[ "${cs__rest:0:2}" == '<<' ]]; then cs__rest=${cs__rest:2}; cs__skip=true; return 0; fi
    if [[ "${cs__rest:0:1}" == '<' && "$cs__arith" == true ]]; then
      # A shift in the body of $(( )).
      cs__rest=${cs__rest:1}; cs__skip=true; return 0
    fi
    if [[ "${cs__rest:0:1}" == '<' ]] && (( cs__depth > cs__base )); then
      # Inside (( )) a << is a shift; inside ( ) it may be either. Either way
      # a here-document guess could hide what follows, so ask.
      CS__UNCLOSED=true
    fi
    if [[ "${cs__rest:0:2}" == '<-' ]]; then
      cs__rest=${cs__rest:2}; cs__heredoc=true; cs__hdmode=-; return 0
    fi
    if [[ "${cs__rest:0:1}" == '<' ]]; then
      cs__rest=${cs__rest:1}; cs__heredoc=true; cs__hdmode=""; return 0
    fi
    [[ "${cs__rest:0:1}" == [\&\>] ]] && cs__rest=${cs__rest:1}
  else
    [[ "${cs__rest:0:1}" == [\>\|\&] ]] && cs__rest=${cs__rest:1}
  fi
  cs__skip=true
}

cs__scan_one() {
  local c before run='^[^][:space:];&|()<>'\''"\$`*?{}~#[]+'
  cs__rest=$1; cs__w=""; cs__f=""; cs__in=false; cs__skip=false; cs__mk=false
  cs__heredoc=false; cs__quoted=false; cs__heredocs=()
  cs__origin=$3; cs__arith=${4:-false}; if [[ "$2" == start ]]; then cs__depth=0; else cs__depth=1; fi
  cs__base=$cs__depth
  CS_SEP[CS_NSEG]=$2; CS_DEPTH[CS_NSEG]=$cs__depth; CS_ORIGIN[CS_NSEG]=$cs__origin
  while [[ -n "$cs__rest" ]]; do
    if [[ "$cs__rest" =~ $run ]]; then
      cs__w+=${BASH_REMATCH[0]}; cs__in=true; cs__rest=${cs__rest:${#BASH_REMATCH[0]}}
      continue
    fi
    c=${cs__rest:0:1}; cs__rest=${cs__rest:1}
    case "$c" in
      ' '|$'\t') cs__flush ;;
      $'\n') cs__segment_end $'\n'; cs__heredoc_bodies || return 1 ;;
      ';') cs__segment_end ';' ;;
      '(') cs__depth=$((cs__depth + 1)); cs__segment_end paren ;;
      ')') cs__depth=$((cs__depth - 1)); cs__segment_end paren ;;
      '&')
        if [[ "${cs__rest:0:1}" == '>' ]]; then
          cs__flush; cs__rest=${cs__rest:1}; cs__redirect '>'
        elif [[ "${cs__rest:0:1}" == '&' ]]; then
          cs__rest=${cs__rest:1}; cs__segment_end '&&'
        else
          cs__segment_end '&'
        fi
        ;;
      '|')
        if [[ "${cs__rest:0:1}" == [\|\&] ]]; then
          c+=${cs__rest:0:1}; cs__rest=${cs__rest:1}
        fi
        cs__segment_end "$c"
        ;;
      '<'|'>')
        if [[ "${cs__rest:0:1}" == '(' ]]; then
          cs__flush; cs__rest=${cs__rest:1}; cs__substitution
          cs__in=true; cs__f+=d; cs__w+="$c(...)"
        else
          # A numeric word directly before the operator is a file descriptor.
          if [[ "$cs__in" == true && -z "$cs__f" && "$cs__w" =~ ^[0-9]+$ ]]; then
            cs__w=""; cs__in=false
          fi
          cs__flush; cs__redirect "$c"
        fi
        ;;
      "'")
        [[ "$cs__rest" == *"'"* ]] || return 1
        cs__in=true; cs__quoted=true
        cs__w+=${cs__rest%%"'"*}; cs__rest=${cs__rest#*"'"}
        ;;
      '"') cs__in=true; cs__quoted=true; cs__double_quote || return 1 ;;
      \\)
        if [[ "${cs__rest:0:1}" == $'\n' ]]; then
          cs__rest=${cs__rest:1}
        else
          cs__in=true; cs__f+=d; cs__w+=${cs__rest:0:1}; cs__rest=${cs__rest:1}
        fi
        ;;
      '$')
        cs__in=true; cs__f+='du'
        if [[ "${cs__rest:0:1}" == '(' ]]; then
          before=$cs__w
          cs__rest=${cs__rest:1}; cs__substitution; cs__note_mktemp "$before"; cs__w+="\$(...)"
        else
          cs__w+='$'
        fi
        ;;
      '`') cs__in=true; cs__f+=d; cs__backtick || return 1; cs__w+="\`...\`" ;;
      '*'|'?'|'[') cs__in=true; cs__f+=g; cs__w+=$c ;;
      '{'|'}')
        # A standalone brace is a group keyword; inside a word it expands.
        if [[ "$cs__in" == true || ( -n "$cs__rest" && "${cs__rest:0:1}" != [[:space:]\;] ) ]]; then
          cs__f+=d
        fi
        cs__in=true; cs__w+=$c
        ;;
      '~') [[ "$cs__in" == true ]] || cs__f+=d; cs__in=true; cs__w+='~' ;;
      '#')
        if [[ "$cs__in" == true ]]; then
          cs__w+='#'
        elif [[ "$cs__rest" == *$'\n'* ]]; then
          cs__rest=$'\n'${cs__rest#*$'\n'}
        else
          cs__rest=""
        fi
        ;;
    esac
  done
  cs__segment_end end
  # A here-document on the last line has no body to skip.
  cs__heredocs=()
}

# Split a command into segments and words. Returns 1 when quoting is
# unbalanced or substitutions nest too deeply; callers should then ask.
cs_scan() {
  local k=0 i s LC_ALL=C
  CS_WORDS=(); CS_FLAGS=(); CS_SEG=(); CS_START=(); CS_END=(); CS_NSEG=0; CS_SEP=(); CS_DEPTH=(); CS_ORIGIN=()
  CS_PENDING=("$1"); CS_PSEG=(-1); CS_PARITH=(false); CS__UNCLOSED=false
  while (( k < ${#CS_PENDING[@]} )); do
    (( k <= 64 )) || return 1
    if (( k == 0 )); then s=start; else s=sub; fi
    cs__scan_one "${CS_PENDING[k]}" "$s" "$k" "${CS_PARITH[k]}" || return 1
    [[ "$CS__UNCLOSED" == false ]] || return 1
    k=$((k + 1))
  done
  for ((i = 0; i < ${#CS_WORDS[@]}; i++)); do
    s=${CS_SEG[i]}
    [[ -n "${CS_START[s]+set}" ]] || CS_START[s]=$i
    CS_END[s]=$((i + 1))
  done
}

# Segment numbers that contain at least one word, in order.
cs_segments() {
  (( ${#CS_START[@]} > 0 )) || return 0
  printf '%s\n' "${!CS_START[@]}"
}

# cs_invocation SEGMENT NAMES_REGEX: find the program the segment runs, looking
# through assignments, keywords, wrappers (sudo, env, xargs, ...) and
# container or remote exec. Sets CS_I, CS_VIA, CS_WRAPPER, CS_PRIV.
cs_invocation() {
  local seg=$1 re="^($2)\$" i j end base
  [[ -n "${CS_START[seg]+set}" ]] || return 1
  i=${CS_START[seg]}; end=${CS_END[seg]}
  while (( i < end )); do
    if [[ "${CS_WORDS[i]}" =~ ^[A-Za-z_][A-Za-z0-9_]*= || "${CS_WORDS[i]}" =~ ^(\{|\}|!|if|then|else|elif|do|while|until)$ ]]; then
      i=$((i + 1)); continue
    fi
    break
  done
  (( i < end )) || return 1
  [[ "${CS_FLAGS[i]}" != *d* ]] || return 1
  base=${CS_WORDS[i]##*/}
  CS_WRAPPER=""; CS_PRIV=false
  if [[ "$base" =~ $re ]]; then CS_I=$i; CS_VIA=direct; return 0; fi
  j=$((i + 1))
  if [[ "$base" =~ ^($CS_WRAPPERS)$ ]]; then
    CS_VIA=wrapper
  elif [[ "$base" =~ ^($CS_EXEC_HOSTS)$ ]]; then
    CS_VIA="exec"
    while (( j < end )) && [[ ! "${CS_WORDS[j]}" =~ ^(exec|run)$ ]]; do j=$((j + 1)); done
    j=$((j + 1))
  elif [[ "$base" == ssh ]]; then
    CS_VIA="exec"
  else
    return 1
  fi
  CS_WRAPPER=$base
  [[ "$base" =~ ^($CS_PRIVILEGED)$ ]] && CS_PRIV=true
  for ((; j < end; j++)); do
    [[ "${CS_FLAGS[j]}" != *d* ]] || continue
    base=${CS_WORDS[j]##*/}
    [[ "$base" =~ ^($CS_PRIVILEGED)$ ]] && CS_PRIV=true
    if [[ "$base" =~ $re ]]; then CS_I=$j; return 0; fi
  done
  return 1
}

# Join the words of the current invocation, from the program on.
cs_text() {
  local seg=$1 j end
  end=${CS_END[seg]}
  CS_TEXT=${CS_WORDS[CS_I]##*/}
  for ((j = CS_I + 1; j < end; j++)); do CS_TEXT+=" ${CS_WORDS[j]}"; done
}

# cs_has_word SEGMENT REGEX: true when a word after the program matches.
cs_has_word() {
  local seg=$1 re="^($2)\$" j end
  end=${CS_END[seg]}
  for ((j = CS_I + 1; j < end; j++)); do
    [[ "${CS_WORDS[j]}" =~ $re ]] && return 0
  done
  return 1
}

cs_context() {
  CS_CWD=""; CS_CWD_OK=false; CS_SID=""; CS__CD_SEEN=false; CS__CD_SEG=-1
  cs__state_scan
  if [[ "$1" == /* && -d "$1" && "$CS__DIR_OK" == true ]]; then CS_CWD=$1; CS_CWD_OK=true; fi
  [[ "$2" =~ ^[A-Za-z0-9_-]+$ ]] && CS_SID=$2
  CS__ROOTS_DONE=false; CS__TOP_DONE=false
  return 0
}

# cs__seps_all FROM TO SEP...: true when every segment after FROM up to TO
# was started by one of the given separators.
cs__seps_all() {
  local n from=$1 to=$2 sep ok
  shift 2
  for ((n = from + 1; n <= to; n++)); do
    ok=false
    for sep in "$@"; do [[ "${CS_SEP[n]:-}" == "$sep" ]] && ok=true; done
    [[ "$ok" == true ]] || return 1
  done
}

# cs__plain SEGMENT: true for a segment of the command itself at the top
# level, not part of a pipeline or sent to the background.
cs__plain() {
  local next=${CS_SEP[$1 + 1]:-end}
  [[ "${CS_ORIGIN[$1]:-1}" == 0 && "${CS_DEPTH[$1]:-1}" == 0 ]] || return 1
  [[ "${CS_SEP[$1]}" != '|' && "${CS_SEP[$1]}" != '|&' ]] || return 1
  [[ "$next" != '|' && "$next" != '|&' && "$next" != '&' ]]
}

# cs__simple FROM TO: true when no segment in the range opens or continues a
# compound command (if, loops, case, braces), whose parts may not run.
cs__simple() {
  local n
  for ((n = $1; n <= $2; n++)); do
    [[ -n "${CS_START[n]+set}" ]] || continue
    [[ ! "${CS_WORDS[CS_START[n]]}" =~ ^(if|then|else|elif|fi|do|done|while|until|for|case|esac|select|function|\{|\}|!)$ ]] || return 1
  done
}

# cs__has_substitution SEGMENT: true when a substitution or here-document
# body was found in the segment.
cs__has_substitution() {
  local k
  for ((k = 1; k < ${#CS_PSEG[@]}; k++)); do [[ "${CS_PSEG[k]}" != "$1" ]] || return 0; done
  return 1
}

# cs_cd SEGMENT: true when the segment is cd, pushd or popd; the caller skips
# it. A cd that opens the command, at the top level, to a literal existing
# directory sets the working directory for everything after it. Any other
# directory change makes the working directory unknown.
cs_cd() {
  local seg=$1 j end w f operand="" option="" target first next
  cs_invocation "$seg" 'cd|pushd|popd' || return 1
  first=$(cs_segments | head -n 1)
  next=${CS_SEP[seg + 1]:-end}
  if [[ "$CS__CD_SEEN" == false && "$seg" == "$first" && "$CS_VIA" == direct && "${CS_WORDS[CS_I]}" == cd \
        && "${CS_SEP[0]}" == start && ( "$next" == '&&' || "$next" == ';' || "$next" == $'\n' || "$next" == end ) \
        && "$CS_I" == "${CS_START[seg]}" && "$CS__STATE_OK" == true ]] \
      && cs__seps_all 0 "$seg" ';' $'\n' && cs__plain "$seg" && ! cs__has_substitution "$seg"; then
    end=${CS_END[seg]}
    for ((j = CS_I + 1; j < end; j++)); do
      w=${CS_WORDS[j]}; f=${CS_FLAGS[j]}
      if [[ -z "$operand" && -z "$option" && "$w" =~ ^-[LP]$ ]]; then option=$w; continue; fi
      [[ -z "$operand" && "$w" == -- ]] && continue
      [[ -z "$operand" ]] || { operand=""; break; }
      # A leading ~ is the only expansion resolved here.
      if [[ "$f" == d && ( "$w" == \~ || "$w" == \~/* ) && "$w" != *[\$\`]* ]]; then
        w=$HOME${w#\~}; f=""
      fi
      [[ -z "$f" ]] || break
      # Other relative names may be looked up through CDPATH.
      [[ "$w" == /* || "$w" == . || "$w" == .. || "$w" == ./* || "$w" == ../* ]] || break
      [[ "$w" == /* || "$CS_CWD_OK" == true ]] || break
      operand=$w
    done
    if [[ -n "$operand" ]]; then
      target=$(CDPATH='' builtin cd -- "${CS_CWD:-/}" 2>/dev/null && CDPATH='' builtin cd ${option:+"$option"} -- "$operand" 2>/dev/null && pwd) || target=""
      if [[ "$target" == /* ]]; then
        CS_CWD=$target; CS_CWD_OK=true; CS__CD_SEEN=true; CS__CD_SEG=$seg; CS__TOP_DONE=false
        return 0
      fi
    fi
  fi
  CS__CD_SEEN=true; CS_CWD_OK=false
  return 0
}

# cs__var_operand WORD FLAGS SEGMENT: true when an rm operand "$NAME",
# "${NAME:?}" or either followed by /literal names a fresh mktemp path or a
# disposable literal path. NAME must be set exactly once, by an
# assignment-only segment at the top level that always runs before this one,
# and appear nowhere else as a word (read, for, export, ...).
cs__var_operand() {
  local word=$1 flags=$2 seg=$3 name rest k a=-1 count=0 w sa value vflags guarded=false
  [[ "$flags" != *g* && "$CS__STATE_OK" == true ]] || return 1
  if [[ "$word" =~ ^\$\{([A-Za-z_][A-Za-z0-9_]*)(:\?[^}]*)?\}(.*)$ ]]; then
    name=${BASH_REMATCH[1]}; rest=${BASH_REMATCH[3]}
    [[ -z "${BASH_REMATCH[2]}" ]] || guarded=true
  elif [[ "$word" =~ ^\$([A-Za-z_][A-Za-z0-9_]*)(.*)$ ]]; then
    name=${BASH_REMATCH[1]}; rest=${BASH_REMATCH[2]}
  else
    return 1
  fi
  [[ -z "$rest" || "$rest" =~ ^(/[A-Za-z0-9._@+,=-]+)+/?$ ]] || return 1
  [[ "$rest/" != */../* && "$rest/" != */./* ]] || return 1
  for ((k = 0; k < ${#CS_WORDS[@]}; k++)); do
    w=${CS_WORDS[k]}
    if [[ "$w" == "$name" || "$w" == "$name"[=+[]* || "$w" == *"{$name="* || "$w" == *"{$name:="* ]]; then
      count=$((count + 1)); a=$k
    fi
  done
  (( count == 1 )) || return 1
  w=${CS_WORDS[a]}; vflags=${CS_FLAGS[a]}; sa=${CS_SEG[a]}
  [[ "$w" == "$name="* && "${CS_ORIGIN[seg]}" == 0 ]] && (( sa < seg )) || return 1
  for ((k = CS_START[sa]; k < CS_END[sa]; k++)); do
    [[ "${CS_WORDS[k]}" =~ ^[A-Za-z_][A-Za-z0-9_]*= ]] || return 1
  done
  cs__plain "$sa" && cs__simple 0 "$seg" || return 1
  # The assignment runs whenever this segment does: it opens its list, follows
  # only the cd that set the working directory, or is joined to it by &&.
  [[ "${CS_SEP[sa]}" == start || "${CS_SEP[sa]}" == ';' || "${CS_SEP[sa]}" == $'\n' ]] \
    || [[ "${CS_SEP[sa]}" == '&&' && "$CS__CD_SEG" == $((sa - 1)) ]] \
    || cs__seps_all "$sa" "$seg" '&&' || return 1
  value=${w#"$name="}
  if [[ "$vflags" == *m* ]]; then
    # TMPDIR may hold spaces; only a quoted expansion keeps the path whole.
    [[ "$flags" != *u* ]] || return 1
    # A failed mktemp leaves NAME empty; a suffix would then name /suffix
    # unless ${NAME:?} stops the command first.
    [[ -z "$rest" || "$guarded" == true ]] || cs__seps_all "$sa" "$seg" '&&'
    return
  fi
  [[ -n "$value" && "$vflags" != *[dg]* && "$value" != *[[:space:]]* ]] || return 1
  [[ "$flags" != *u* || "$CS__IFS" == false ]] || return 1
  cs_path_disposable "$value$rest" "" || cs_path_artifact "$value$rest" ""
}

# cs__set_options SEGMENT: true when the segment is `set` with only the
# options that stop or trace a command (e, u, x, and -o pipefail, errexit,
# nounset, xtrace), in either - or + form, as in `set -euo pipefail`. Every
# other option can change how later words run (-k turns NAME=value arguments
# into assignments; -P, -B, -f and posix change cd, braces and globs), and any
# other argument, including `--` and positional parameters, is a state change.
cs__set_options() {
  local j w named=false
  cs_invocation "$1" set && [[ "$CS_VIA" == direct ]] || return 1
  (( CS_I + 1 < CS_END[$1] )) || return 1
  for ((j = CS_I + 1; j < CS_END[$1]; j++)); do
    w=${CS_WORDS[j]}
    [[ -z "${CS_FLAGS[j]}" ]] || return 1
    if [[ "$named" == true ]]; then
      [[ "$w" =~ ^(pipefail|errexit|nounset|xtrace)$ ]] || return 1
      named=false
    elif [[ "$w" =~ ^[-+][eux]*o$ ]]; then
      named=true
    else
      [[ "$w" =~ ^[-+][eux]+$ ]] || return 1
    fi
  done
  [[ "$named" == false ]]
}

# cs__state_scan: set CS__DIR_OK unless some segment runs code the scanner
# cannot see (eval, source, trap, a function definition, a dynamic program
# name, ...), which may change the directory; set CS__STATE_OK when, in
# addition, no builtin can rebind a variable without naming it (declare -n,
# read, printf -v, ...). Functions and aliases from the user's environment
# remain unseen.
cs__state_scan() {
  local seg i w fn_keyword='(^|[^A-Za-z0-9_])function[[:space:]]' fn_parens='[A-Za-z0-9_][[:space:]]*[(][)][[:space:]]*[{(]'
  CS__DIR_OK=true; CS__STATE_OK=true; CS__IFS=false
  for w in ${CS_WORDS[@]+"${CS_WORDS[@]}"}; do
    [[ ! "$w" =~ ^IFS(\+?=|$) ]] || CS__IFS=true
  done
  # A function body runs wherever the function is called.
  if [[ "${CS_PENDING[0]}" =~ $fn_keyword || "${CS_PENDING[0]}" =~ $fn_parens ]]; then
    CS__DIR_OK=false
  fi
  for seg in $(cs_segments); do
    i=${CS_START[seg]}
    while (( i < CS_END[seg] )) && [[ "${CS_WORDS[i]}" =~ ^[A-Za-z_][A-Za-z0-9_]*\+?= || "${CS_WORDS[i]}" =~ ^(\{|\}|!|if|then|else|elif|do|while|until)$ ]]; do
      i=$((i + 1))
    done
    (( i < CS_END[seg] )) || continue
    if [[ "${CS_FLAGS[i]}" == *d* ]] \
        || cs_invocation "$seg" 'eval|source|\.|exec|builtin|command|trap|coproc|enable|alias|unalias|pushd|popd'; then
      CS__DIR_OK=false
    fi
    if cs__set_options "$seg"; then
      continue
    fi
    if cs_invocation "$seg" 'declare|typeset|local|export|readonly|unset|read|mapfile|readarray|let|set|shopt|getopts|hash' \
        || { cs_invocation "$seg" printf && cs_has_word "$seg" '-v.*'; }; then
      CS__STATE_OK=false
    fi
  done
  [[ "$CS__DIR_OK" == true ]] || CS__STATE_OK=false
  return 0
}

# Lexically normalize an absolute or working-directory-relative path into
# CS_PATH. Rejects ".." components rather than resolving them.
cs__normalize() {
  local p=$1 out="" part
  local -a parts=()
  [[ -n "$p" ]] || return 1
  if [[ "$p" != /* ]]; then
    [[ "$CS_CWD_OK" == true ]] || return 1
    p="$CS_CWD/$p"
  fi
  IFS=/ read -ra parts <<< "$p"
  for part in ${parts[@]+"${parts[@]}"}; do
    case "$part" in
      ''|.) ;;
      ..) return 1 ;;
      *) out+="/$part" ;;
    esac
  done
  CS_PATH=${out:-/}
}

# Resolve the symlinks of an absolute directory path into CS_PHYS; missing
# trailing components are kept as written.
cs__physical_dir() {
  local p=$1 suffix="" resolved
  while [[ ! -d "$p" ]]; do
    suffix="/${p##*/}$suffix"; p=${p%/*}
    [[ -n "$p" ]] || p=/
  done
  resolved=$(cd -P -- "$p" 2>/dev/null && pwd -P) || return 1
  CS_PHYS=${resolved%/}$suffix
  [[ -n "$CS_PHYS" ]] || CS_PHYS=/
}

# Split a path into its physical location: CS_REAL (physical parent plus the
# final component as written). Globs are allowed in the final component only,
# and never in a way that can match dot entries such as ".*".
cs__real_path() {
  local word=$1 flags=$2 last parent
  [[ "$flags" != *d* ]] || return 1
  cs__normalize "$word" || return 1
  [[ "$CS_PATH" != / ]] || return 1
  last=${CS_PATH##*/}; parent=${CS_PATH%/*}
  [[ -n "$parent" ]] || parent=/
  if [[ "$flags" == *g* ]]; then
    [[ "$parent" != *[*?[]* && "$last" != .* ]] || return 1
  fi
  # "rm -r link/" acts on the link target, which may be anywhere.
  if [[ "$word" == */ && -L "$CS_PATH" ]]; then return 1; fi
  cs__physical_dir "$parent" || return 1
  CS_REAL=${CS_PHYS%/}/$last
}

cs__add_root() {
  local physical
  physical=$(cd -P -- "$1" 2>/dev/null && pwd -P) || return 0
  case "$physical" in
    /|/tmp|/var/tmp|/private/tmp|/private/var/tmp|/home|/Users|"$HOME") return 0 ;;
  esac
  [[ "$physical" != "$(cd -P -- "$HOME" 2>/dev/null && pwd -P)" ]] || return 0
  CS_ROOTS+=("$physical")
}

# Disposable roots: this Claude Code session's own temporary directory
# (<tmp>/claude-<uid>/<project>/<session_id>) plus any directory listed in
# CLAUDE_HOOK_DISPOSABLE_ROOTS (colon-separated absolute paths).
cs__init_roots() {
  local base dir uid
  local -a extra=()
  [[ "$CS__ROOTS_DONE" == false ]] || return 0
  CS__ROOTS_DONE=true; CS_ROOTS=()
  if [[ -n "$CS_SID" ]]; then
    uid=$(id -u)
    for base in "/tmp/claude-$uid" "${TMPDIR:-/tmp}/claude-$uid"; do
      base=${base//\/\//\/}
      [[ -d "$base" && -O "$base" ]] || continue
      for dir in "$base"/*/"$CS_SID"; do
        [[ -d "$dir" && ! -L "$dir" && -O "$dir" ]] && cs__add_root "$dir"
      done
    done
  fi
  IFS=: read -ra extra <<< "${CLAUDE_HOOK_DISPOSABLE_ROOTS:-}"
  for dir in ${extra[@]+"${extra[@]}"}; do
    # Why: a scratch folder replaced by a link would make its target disposable.
    while [[ "$dir" == */ || "$dir" == */. ]]; do dir=${dir%.}; dir=${dir%/}; done
    [[ "$dir" == /* && "$dir/" != */../* && -d "$dir" && ! -L "$dir" ]] && cs__add_root "$dir"
  done
  return 0
}

# cs_path_disposable WORD FLAGS [equal]: true when the path is inside a
# disposable root. With "equal", the root itself is accepted too.
cs_path_disposable() {
  local root
  cs__real_path "$1" "$2" || return 1
  cs__init_roots
  (( ${#CS_ROOTS[@]} > 0 )) || return 1
  for root in "${CS_ROOTS[@]}"; do
    [[ "$CS_REAL" == "$root"/* ]] && return 0
    [[ "${3:-}" == equal && "$CS_REAL" == "$root" ]] && return 0
  done
  return 1
}

cs__repo_top() {
  local top
  if [[ "$CS__TOP_DONE" == false ]]; then
    CS__TOP_DONE=true; CS_TOP=""
    if [[ "$CS_CWD_OK" == true ]]; then
      top=$(git -c core.fsmonitor=false -C "$CS_CWD" rev-parse --show-toplevel 2>/dev/null) || top=""
      [[ -n "$top" ]] && top=$(cd -P -- "$top" 2>/dev/null && pwd -P) || top=""
      case "$top" in
        ''|/|"$HOME") top="" ;;
      esac
      [[ -z "$top" || "$top" != "$(cd -P -- "$HOME" 2>/dev/null && pwd -P)" ]] || top=""
      CS_TOP=$top
    fi
  fi
  [[ -n "$CS_TOP" ]]
}

# cs_path_in_repo WORD FLAGS [equal]: true when the path is inside the Git
# work tree of the working directory.
cs_path_in_repo() {
  cs__real_path "$1" "$2" || return 1
  cs__repo_top || return 1
  [[ "$CS_REAL" == "$CS_TOP"/* ]] && return 0
  [[ "${3:-}" == equal && "$CS_REAL" == "$CS_TOP" ]]
}

cs_artifact_name() {
  [[ "$1" =~ ^($CS_ARTIFACT_NAMES)$ || "$1" == *.egg-info || "$1" == \*.pyc || "$1" == \*.pyo ]]
}

# cs_path_artifact WORD FLAGS: true for a regenerable build or cache path in
# the current Git work tree that Git ignores.
cs_path_artifact() {
  local rel part found=false
  local -a parts=()
  cs_path_in_repo "$1" "$2" || return 1
  rel=${CS_REAL#"$CS_TOP"/}
  IFS=/ read -ra parts <<< "$rel"
  for part in ${parts[@]+"${parts[@]}"}; do
    cs_artifact_name "$part" && found=true
  done
  [[ "$rel" == *.pyc || "$rel" == *.pyo ]] && found=true
  [[ "$found" == true ]] || return 1
  # Git does not report a path as ignored while it holds tracked files.
  git -c core.fsmonitor=false -C "$CS_TOP" check-ignore -q -- "$rel" 2>/dev/null
}

# cs_rm_safe SEGMENT: rm or rmdir at CS_I. Plain removal of literal paths is
# not gated; recursive, forced or globbed removal passes only for disposable
# or ignored build paths.
cs_rm_safe() {
  local seg=$1 j end w f risky=false options=true
  local -a operands=()
  end=${CS_END[seg]}
  for ((j = CS_I + 1; j < end; j++)); do
    w=${CS_WORDS[j]}; f=${CS_FLAGS[j]}
    if [[ "$options" == true && "$w" == -- ]]; then options=false; continue; fi
    if [[ "$options" == true && "$w" == -?* ]]; then
      case "$w" in
        --recursive|--force) risky=true ;;
        --*) ;;
        *[rRf]*) risky=true ;;
      esac
      [[ "$f" != *[dg]* ]] || risky=true
      continue
    fi
    operands+=("$j")
    [[ "$f" != *g* ]] || risky=true
  done
  [[ "$risky" == true ]] || return 0
  (( ${#operands[@]} > 0 )) || return 1
  [[ "$CS_VIA" != exec && "$CS_PRIV" == false ]] || return 1
  for j in "${operands[@]}"; do
    cs_path_disposable "${CS_WORDS[j]}" "${CS_FLAGS[j]}" \
      || cs_path_artifact "${CS_WORDS[j]}" "${CS_FLAGS[j]}" \
      || cs__var_operand "${CS_WORDS[j]}" "${CS_FLAGS[j]}" "$seg" || return 1
  done
}

# cs_find_safe SEGMENT: find at CS_I. Sets CS_REASON when it is not safe.
cs_find_safe() {
  local seg=$1 j end w delete=false has_name=false plain=true mindepth=0
  local -a starts=() start_flags=()
  end=${CS_END[seg]}
  j=$((CS_I + 1))
  while (( j < end )) && [[ "${CS_WORDS[j]}" != -* && ! "${CS_WORDS[j]}" =~ ^(\(|\)|!|,)$ ]]; do
    starts+=("${CS_WORDS[j]}"); start_flags+=("${CS_FLAGS[j]}"); j=$((j + 1))
  done
  for ((; j < end; j++)); do
    w=${CS_WORDS[j]}
    case "$w" in
      -delete) delete=true ;;
      -exec|-execdir|-ok|-okdir)
        if (( j + 1 < end )) && [[ "${CS_WORDS[j+1]##*/}" =~ ^(rm|rmdir|unlink|shred)$ ]]; then
          CS_REASON="find runs a removal command; confirm the target and scope."
          return 1
        fi
        plain=false
        ;;
      -name|-iname)
        j=$((j + 1)); has_name=true
        ;;
      -type|-maxdepth) j=$((j + 1)) ;;
      -mindepth) j=$((j + 1)); [[ "${CS_WORDS[j]:-0}" =~ ^[0-9]+$ ]] && mindepth=${CS_WORDS[j]} ;;
      -print|-empty|-depth) ;;
      *) plain=false ;;
    esac
  done
  [[ "$delete" == true ]] || return 0
  CS_REASON="find -delete removes files; confirm the target and scope."
  [[ "$CS_VIA" != exec && "$CS_PRIV" == false ]] || return 1
  if (( ${#starts[@]} == 0 )); then starts=(.); start_flags=(""); fi
  local all_disposable=true k
  for k in "${!starts[@]}"; do
    if ! cs_path_disposable "${starts[k]}" "${start_flags[k]}"; then
      if [[ "$has_name" == true || "$mindepth" -ge 1 ]]; then
        cs_path_disposable "${starts[k]}" "${start_flags[k]}" equal || all_disposable=false
      else
        all_disposable=false
      fi
    fi
  done
  # A name predicate does not prove that actual matches are untracked or owned.
  # Only task-owned scratch is eligible for quiet find -delete.
  [[ "$all_disposable" == true && "$plain" == true ]]
}

# cs_sqlite_local SEGMENT: sqlite3 at CS_I works on an in-memory database or
# on a file inside a disposable root or the current Git work tree.
cs_sqlite_local() {
  local seg=$1 j end w db="" found=false
  end=${CS_END[seg]}
  [[ "$CS_VIA" != exec && "$CS_PRIV" == false ]] || return 1
  for ((j = CS_I + 1; j < end; j++)); do
    w=${CS_WORDS[j]}
    if [[ "$w" == -* ]]; then
      case "${w#-}" in
        -cmd|cmd|-init|init|-separator|separator|-newline|newline|-nullvalue|nullvalue|-escape|escape) j=$((j + 1)) ;;
        -*|batch|bail|header|noheader|csv|json|line|list|column|box|table|markdown|html|quote|tabs|ascii|readonly|echo|interactive|safe|nofollow|stats) ;;
        *) return 1 ;;
      esac
      continue
    fi
    db=$w; found=true
    [[ "${CS_FLAGS[j]}" != *[dg]* ]] || return 1
    break
  done
  [[ "$found" == false || "$db" == :memory: ]] && return 0
  cs_path_disposable "$db" "" || cs_path_in_repo "$db" ""
}

cs__pg_dbarg() {
  local value=$1 pair
  local -a pairs=()
  local uri='^postgres(ql)?://([A-Za-z0-9._-]+)(:([0-9]+))?/([A-Za-z0-9._-]+)$'
  if [[ "$value" =~ $uri ]]; then
    [[ -z "$cs__pg_host$cs__pg_port$cs__pg_db" ]] || return 1
    cs__pg_host=${BASH_REMATCH[2]}; cs__pg_port=${BASH_REMATCH[4]}; cs__pg_db=${BASH_REMATCH[5]}
    cs__pg_connection=true
  elif [[ "$value" == *=* ]]; then
    [[ -z "$cs__pg_host$cs__pg_port$cs__pg_db" ]] || return 1
    read -ra pairs <<< "$value"
    for pair in ${pairs[@]+"${pairs[@]}"}; do
      case "$pair" in
        host=*) [[ -z "$cs__pg_host" ]] || return 1; cs__pg_host=${pair#*=} ;;
        port=*) [[ -z "$cs__pg_port" ]] || return 1; cs__pg_port=${pair#*=} ;;
        dbname=*) [[ -z "$cs__pg_db" ]] || return 1; cs__pg_db=${pair#*=} ;;
        *) return 1 ;;
      esac
    done
    cs__pg_connection=true
  else
    [[ "$value" =~ ^[A-Za-z0-9._-]+$ && -z "$cs__pg_db" ]] || return 1
    cs__pg_db=$value
  fi
}

# cs_pg_dev_target SEGMENT: psql at CS_I connects to a host and database that
# are both explicit in the command and listed in the dev-target allowlist
# (${CLAUDE_HOOK_POSTGRES_DEV_TARGETS:-~/.config/claude-hooks/postgres-dev-targets}),
# one "host[:port]/dbname" per line. localhost alone is never trusted: a port
# forward to a production database also listens there.
cs_pg_dev_target() {
  local seg=$1 j end w f positional=0 file entry target
  cs__pg_host=""; cs__pg_port=""; cs__pg_db=""; cs__pg_connection=false
  [[ "$CS_VIA" == direct && "$CS_PRIV" == false ]] || return 1
  # libpq can route using these even when host/dbname are explicit. Do not
  # partially interpret services or hostaddr, including inherited defaults.
  [[ -z "${PGHOSTADDR:-}${PGSERVICE:-}${PGSERVICEFILE:-}" ]] || return 1
  end=${CS_END[seg]}
  for ((j = CS_START[seg]; j < CS_I; j++)); do
    w=${CS_WORDS[j]}
    [[ "$w" == PG*=* && "${CS_FLAGS[j]}" == *d* ]] && return 1
    case "$w" in
      PGHOST=*) cs__pg_host=${w#*=} ;;
      PGPORT=*) cs__pg_port=${w#*=} ;;
      PGDATABASE=*) cs__pg_db=${w#*=} ;;
      PGHOSTADDR=*|PGSERVICE=*|PGSERVICEFILE=*|PGPASSWORD=*) return 1 ;;
    esac
  done
  for ((j = CS_I + 1; j < end; j++)); do
    w=${CS_WORDS[j]}; f=${CS_FLAGS[j]}
    case "$w" in
      -h|--host|-p|--port|-d|--dbname)
        [[ "$cs__pg_connection" == false ]] || return 1
        j=$((j + 1))
        (( j < end )) && [[ "${CS_FLAGS[j]}" != *d* ]] || return 1
        case "$w" in
          -h|--host) [[ -z "$cs__pg_host" ]] || return 1; cs__pg_host=${CS_WORDS[j]} ;;
          -p|--port) [[ -z "$cs__pg_port" ]] || return 1; cs__pg_port=${CS_WORDS[j]} ;;
          *) cs__pg_dbarg "${CS_WORDS[j]}" || return 1 ;;
        esac
        ;;
      -c|--command|-f|--file|-U|--username|-v|--set|--variable|-o|--output|-L|--log-file|-F|--field-separator|-R|--record-separator|-P|--pset|-T|--table-attr) j=$((j + 1)) ;;
      --host=*|--port=*|--dbname=*|-h?*|-p?*|-d?*)
        [[ "$cs__pg_connection" == false ]] || return 1
        [[ "$f" != *d* ]] || return 1
        case "$w" in
          --host=*) [[ -z "$cs__pg_host" ]] || return 1; cs__pg_host=${w#*=} ;;
          --port=*) [[ -z "$cs__pg_port" ]] || return 1; cs__pg_port=${w#*=} ;;
          --dbname=*) cs__pg_dbarg "${w#*=}" || return 1 ;;
          -h*) [[ -z "$cs__pg_host" ]] || return 1; cs__pg_host=${w#-h} ;;
          -p*) [[ -z "$cs__pg_port" ]] || return 1; cs__pg_port=${w#-p} ;;
          -d*) cs__pg_dbarg "${w#-d}" || return 1 ;;
        esac
        ;;
      -*) ;;
      *)
        positional=$((positional + 1))
        if (( positional == 1 )); then
          [[ "$f" != *d* ]] || return 1
          cs__pg_dbarg "$w" || return 1
        fi
        ;;
    esac
  done
  [[ "$cs__pg_host" =~ ^[A-Za-z0-9._-]+$ && "$cs__pg_db" =~ ^[A-Za-z0-9._-]+$ ]] || return 1
  [[ -n "$cs__pg_port" || -z "${PGPORT:-}" ]] || return 1
  [[ -n "$cs__pg_port" ]] || cs__pg_port=5432
  [[ "$cs__pg_port" =~ ^[0-9]+$ ]] || return 1
  target=$(printf '%s' "$cs__pg_host" | tr '[:upper:]' '[:lower:]'):$cs__pg_port/$cs__pg_db
  file=${CLAUDE_HOOK_POSTGRES_DEV_TARGETS:-${XDG_CONFIG_HOME:-$HOME/.config}/claude-hooks/postgres-dev-targets}
  [[ -f "$file" ]] || return 1
  while IFS= read -r entry || [[ -n "$entry" ]]; do
    entry=${entry%%#*}
    entry=${entry//[[:space:]]/}
    [[ "$entry" == */* ]] || continue
    [[ "${entry%%/*}" == *:* ]] || entry="${entry%%/*}:5432/${entry#*/}"
    entry="$(printf '%s' "${entry%%/*}" | tr '[:upper:]' '[:lower:]')/${entry#*/}"
    [[ "$entry" == "$target" ]] && return 0
  done < "$file"
  return 1
}
