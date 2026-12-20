# Installation options

For a source checkout, use the [quick start](../README.md#quick-start). For a packaged build, use the local archive below. The public distribution commands apply after publication.

## Install a local archive

Use an Apple silicon version of Node 24 LTS or 22.22.2+ on 22.x and Apple Command Line Tools. From the folder containing the release files, verify the checksum against a trusted copy first.

```sh
grep -F '  maczigbee-0.1.0-alpha.1.tgz' SHA256SUMS | shasum -a 256 -c - &&
  npm install --global --ignore-scripts ./maczigbee-0.1.0-alpha.1.tgz &&
  maczigbee doctor
```

If your npm prefix is read-only, use the [source quickstart](../README.md) or a user-owned prefix. The app refuses to run as root. To test without a global installation, use the following commands after verifying the package.

```sh
npm install --prefix ./maczigbee-test --ignore-scripts ./maczigbee-0.1.0-alpha.1.tgz
./maczigbee-test/node_modules/.bin/maczigbee doctor --json
```

After a global install, run `maczigbee pair` for your [first device](../README.md#pair-your-first-device) or `maczigbee start` to resume.

## npm after publication

```sh
npm install --global --ignore-scripts maczigbee@0.1.0-alpha.1
maczigbee doctor
```

## Download with curl after the GitHub release

The download is a versioned npm tarball. Inspect the downloaded files before installing. A checksum from the same server helps detect corruption. Verify its authenticity separately.

```sh
base='https://github.com/mklikushin/maczigbee/releases/download/v0.1.0-alpha.1'
curl -fL --proto '=https' --proto-redir '=https' -O "$base/maczigbee-0.1.0-alpha.1.tgz" &&
  curl -fL --proto '=https' --proto-redir '=https' -O "$base/SHA256SUMS" &&
  grep -F '  maczigbee-0.1.0-alpha.1.tgz' SHA256SUMS | shasum -a 256 -c - &&
  npm install --global --ignore-scripts ./maczigbee-0.1.0-alpha.1.tgz
```

## Homebrew after the tap is published

```sh
brew tap mklikushin/maczigbee
brew install mklikushin/maczigbee/maczigbee
maczigbee doctor
```

This route uses the separate `mklikushin/homebrew-maczigbee` tap with a versioned formula and Node 24. It is independent of Homebrew core.

## Stop and remove

Press Control-C before uninstalling. Use `npm uninstall --global maczigbee` or `brew uninstall maczigbee` for the corresponding installation. Uninstallation preserves the private network directory so devices can reconnect after reinstalling.
