# Contributing to the Compatibility Lab

The easiest contribution is a new command test. It is **one corpus entry**.

## Add a command test

Open `compat/corpus/commands.js` and add an entry in the right category:

```js
S("GETRANGE", "string", [["SET", K + "a", "hello"]],
  [v("happy", ["GETRANGE", K + "a", "0", "4"]),
   v("missing", ["GETRANGE", K + "nope", "0", "-1"])]),
```

Rules:

- `S(...)` = supported (must match real Redis), `B(...)` = blocked by gate.
  Only mark `S` when the allowlist actually lets it through — the matrix
  must stay honest.
- `{k}` is replaced with a unique per-run prefix. Always prefix your keys.
- Cover at least: happy path, missing key, and WRONGTYPE or wrong-args
  where they apply.
- `compare`: `exact` (default), `sorted` (unordered replies),
  `tolerance` (TTL/floats), `error-prefix` (error cases), `scan`.
- Setup steps run on both sides before the vectors, in order.

Then validate and run:

```sh
node compat/runner/run.js --validate
REDIS_URL=redis://127.0.0.1:6379 REDRELAY_URI='redrelay://<token>@<hub>/0' \
  node compat/runner/run.js --only GETRANGE
```

## Fix a failing command

A `fail` means RedRelay and real Redis disagree. Fix the gate, gateway
reply shape, or SDK — or, if the behaviour change is intentional, update
the corpus entry and say why in the PR. Never delete a vector to go green.

## Report bugs

Include: command, vector name, Redis version (7 or 8), the `detail` line
from the report JSON, and SDK + version if it came from an SDK suite.

## Ownership / license

RedRelay is open-source software licensed under the **Apache License 2.0** (see root `LICENSE` and `NOTICE`).
Contributing test cases, bug reports, and compatibility findings is welcome;
contributions do not transfer ownership of RedRelay, and code changes are
accepted at the maintainer's discretion under the project license.
