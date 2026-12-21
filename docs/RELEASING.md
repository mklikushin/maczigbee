# Release checklist

Review the [tested hardware](COMPATIBILITY.md) and [draft release notes](ALPHA.md). The MIT release archives ship maczigbee source. Keep dependencies external and [review GPL requirements](../THIRD_PARTY.md#redistributing-a-build) before distributing a combined build.

Use a clean checkout on an arm64 Mac with Apple Command Line Tools and Node 24 or 22.22.2+ on 22.x. This guide uses the proposed GitHub owner `mklikushin` and package `maczigbee`. Confirm ownership and current name availability before publishing. The build and smoke tests do not publish.

1. Review the license, [code provenance](../THIRD_PARTY.md), compatibility claims and repository identity. Keep the public project separate from all prototype files and real network state.
2. Set the release version in package.json, npm-shrinkwrap.json and the installation examples. Run the checks below.
3. Review the allowlisted archive contents printed by npm. Confirm that the version and repository are correct, all source files ship, and no data, keys, logs, host paths, personal contact details, Python files, compiled programs or installed dependencies are present.
4. Tag the reviewed commit with the matching release tag. For this candidate the proposed tag is `v0.1.0-alpha.2`. Attach both archives, the formula and SHA256SUMS from `dist/` to the GitHub release. Verify the download before announcing it.
5. If separately approved for npm, publish the **same** package tarball under the `alpha` tag using a maintainer account with 2FA or trusted publishing. Reserve `latest` for a stable version.
6. In a separate `homebrew-maczigbee` tap, place the generated `maczigbee.rb` under `Formula/`. It points to that GitHub release and pins the exact npm archive checksum. Run a full tap installation and `brew test mklikushin/maczigbee/maczigbee` on a clean Mac after the asset exists. Inspect any Homebrew cooldown or dependency error before distributing.
7. Verify each public URL and command in INSTALL.md from an unrelated directory, including the local web app, a fresh pairing, a restart and a changed reading. Record failures as well as successes.

## Local checks

```sh
npm ci --ignore-scripts
npm test
npm run build
npm run release:local
node scripts/smoke.js
npm publish --dry-run --ignore-scripts --tag alpha ./dist/maczigbee-0.1.0-alpha.2.tgz
```

`release:local` stages only named files, builds a source archive and an npm package, verifies the files and owner metadata, then emits the Homebrew formula and checksums. `smoke.js` uses an ephemeral loopback download server and a temporary npm prefix. It checks the CLI and compilation without opening a radio or publishing the package. Installing dependencies can contact the npm registry.

The package compiles its helper from source when invoked. If adding prebuilt binaries later, separately review signing, notarization, licenses and distribution of corresponding source.

References include [npm package publishing](https://docs.npmjs.com/creating-and-publishing-unscoped-public-packages/), [npm shrinkwrap](https://docs.npmjs.com/cli/v11/configuring-npm/npm-shrinkwrap-json/), [Homebrew’s Node guidance](https://docs.brew.sh/Language-Specific-Formulae) and [creating a tap](https://docs.brew.sh/How-to-Create-and-Maintain-a-Tap).
