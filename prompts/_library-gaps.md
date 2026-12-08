For each part of the design, check the libraries the project depends on, and first the ones whose
repo this backlog lists (in `backlog.json` `repos`). If one does the part, the design uses it and
names the component. If a library whose repo this backlog lists almost does it, the design changes
the library: add a story in the library's repo, ordered before the stories that use it. Never
design the project around a gap in a library whose repo this backlog lists.
