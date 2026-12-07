# The uTop item definitions: a test fixture

The `.yaml` files here are a copy of the uTop item definitions in the backlog repo,
`docs/bl-refactor/presentations/tutorial/utop-backlog/config/items/*.yaml`. The tests read the
`initial`, `statuses` and `properties` of a type from this copy (`itemStatusLines` in
`next/test/helpers/config-fixture.js`, F-191 D1), not from the backlog repo. The copy has no
`dir`, as the source has none; a test's item definition adds its own. When the source changes,
copy the files again.
