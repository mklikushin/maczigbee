# Installation options

Choose [Homebrew](#homebrew), [npm](#npm), [source](#from-source) or a [release archive](https://github.com/mklikushin/maczigbee/releases/tag/v0.1.0-alpha.2). All routes require Apple Command Line Tools and an Apple silicon Mac with a Thread radio.

## From source

Use arm64 Node.js 24 or 22.22.2+ on the 22.x line.

```sh
git clone https://github.com/mklikushin/maczigbee.git
cd maczigbee
npm ci --ignore-scripts
./bin/maczigbee.js doctor
```

Run `./bin/maczigbee.js pair` for your first device, then `./bin/maczigbee.js start` for later sessions.

## Install a local archive

Use an Apple silicon version of Node 24 LTS or 22.22.2+ on 22.x and Apple Command Line Tools. From the folder containing the release files, verify the checksum against a trusted copy first.

```sh
grep -F '  maczigbee-0.1.0-alpha.2.tgz' SHA256SUMS | shasum -a 256 -c - &&
  npm install --global --ignore-scripts ./maczigbee-0.1.0-alpha.2.tgz &&
  maczigbee doctor
```

If your npm prefix is read-only, use the [source quickstart](../README.md) or a user-owned prefix. The app refuses to run as root. To test without a global installation, use the following commands after verifying the package.

```sh
npm install --prefix ./maczigbee-test --ignore-scripts ./maczigbee-0.1.0-alpha.2.tgz
./maczigbee-test/node_modules/.bin/maczigbee doctor --json
```

After a global install, run `maczigbee pair` for your [first device](../README.md#pair-your-first-device) or `maczigbee start` to resume.

## npm

Use `maczigbee@alpha` to follow the alpha channel or pin this version.

```sh
npm install --global --ignore-scripts maczigbee@0.1.0-alpha.2
maczigbee doctor
```

## Download with curl

The download is a versioned npm tarball. Inspect the downloaded files before installing. A checksum from the same server helps detect corruption. Verify its authenticity separately.

```sh
base='https://github.com/mklikushin/maczigbee/releases/download/v0.1.0-alpha.2'
curl -fL --proto '=https' --proto-redir '=https' -O "$base/maczigbee-0.1.0-alpha.2.tgz" &&
  curl -fL --proto '=https' --proto-redir '=https' -O "$base/SHA256SUMS" &&
  grep -F '  maczigbee-0.1.0-alpha.2.tgz' SHA256SUMS | shasum -a 256 -c - &&
  npm install --global --ignore-scripts ./maczigbee-0.1.0-alpha.2.tgz
```

## Homebrew

```sh
brew tap mklikushin/maczigbee
brew trust --formula mklikushin/maczigbee/maczigbee
brew install mklikushin/maczigbee/maczigbee
maczigbee doctor
```

The [tap](https://github.com/mklikushin/homebrew-maczigbee) pins the release checksum and installs Node 24. The [trust command](https://docs.brew.sh/Tap-Trust) applies only to this formula.

## Stop and remove

Press Control-C before uninstalling. Use `npm uninstall --global maczigbee` or `brew uninstall maczigbee` for the corresponding installation. Uninstallation preserves the private network directory so devices can reconnect after reinstalling.
