# Contributing

Use Node 24 on an Apple silicon Mac with Apple Command Line Tools. Run `npm ci --ignore-scripts`, `npm test` and `npm run build`. The test suite exercises local framing, configuration, process ownership and CLI checks. It does not claim a physical radio or pair any devices. Keep test inputs synthetic.

For a hardware report, include the Mac model identifier, chip, macOS version, maczigbee version, device model, and which step worked. Distinguish a successful startup, a fresh pairing and a new report after a restart. See [compatibility](docs/COMPATIBILITY.md). Never post personal sensor data, identifiers, network keys or raw logs.

Keep the default local-only, joining closed, and Apple services untouched. Include tests with changes. State how any external code is licensed. See [third-party provenance](THIRD_PARTY.md).
