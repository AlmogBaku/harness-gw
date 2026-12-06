#!/bin/sh
# Prints the licence of Go and of every module the Go program in this folder
# is built from, itself included, for whoever hands the built library on. A
# module with no licence file stops it:
#
#   sh go-licenses.sh > licenses.txt
set -eu

rule=------------------------------------------------------------------------

printf 'Go\n\n'
cat "$(go env GOROOT)/LICENSE"

go list -deps -f '{{with .Module}}{{.Path}}{{with .Version}}@{{.}}{{end}} {{.Dir}}{{end}}' . |
  sort -u |
  while read -r module dir; do
    files=$(find "$dir" -maxdepth 1 -type f \
      \( -iname 'licen[cs]e*' -o -iname 'copying*' -o -iname 'notice*' \) | sort)
    if [ -z "$files" ]; then
      echo "$module ships no licence file" >&2
      exit 1
    fi
    printf '\n\n%s\n\n%s\n' "$rule" "$module"
    for file in $files; do
      printf '\n'
      cat "$file"
    done
  done
