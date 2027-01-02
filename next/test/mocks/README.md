Each op in `OPS` has one mock here, `<op>.js`, named as the op is registered.
Its default export is `{ argv, ctx }`: the arguments as typed, which the op's parser parses as `dispatch` builds it (`addOpArgs`, with an action's name first for an op with `actions`; for an op with `configured`, the op that the mock's configuration shapes, `opOf`), and the context of the run on mock data (`next/test/op-schemas.test.js`).
`default-backlog.js` is not a mock: a mock that runs on the default `engineBacklog()` takes its own copy from its `defaultBacklog()`, so the process builds that backlog once.
