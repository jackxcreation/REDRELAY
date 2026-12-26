# RedRelay Reliability Lab

Isolated reliability, compatibility, chaos, failover, integrity, SDK parity, and benchmark lab for RedRelay.

## Quick Start

    cd reliability-lab && npm install
    node bin/redrelay-lab.js doctor
    node bin/redrelay-lab.js run --suite all

## Contributing
- Redis command cases: ../compat/corpus/commands.js
- SDK consistency cases: specs/sdk-spec.json
- Chaos scenarios: modules/chaos.js
- Benchmarks: modules/benchmark.js
