// SPDX-License-Identifier: MIT
import {createHash} from 'node:crypto';
import {execFileSync as exec} from 'node:child_process';
import {copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {tmpdir} from 'node:os';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';

process.chdir(fileURLToPath(new URL('..', import.meta.url)));
const pkg = JSON.parse(readFileSync('package.json'));
const version = pkg.version;
const repo = pkg.repository.url.match(/^git\+(https:\/\/github\.com\/[\w-]+\/maczigbee)\.git$/)?.[1];
assert(repo && /^\d+\.\d+\.\d+-alpha\.\d+$/.test(version), 'Review the repository URL and alpha version');
assert.equal(pkg.publishConfig?.tag, 'alpha', 'Keep prereleases off the latest tag');
const lock = JSON.parse(readFileSync('npm-shrinkwrap.json'));
assert.equal(pkg.license, 'MIT');
assert.equal(lock.packages[''].license, pkg.license);
assert.match(readFileSync('LICENSE', 'utf8'), /^MIT License\n/);
assert.equal(lock.version, version);
assert.equal(lock.packages[''].version, version);
assert.deepEqual(lock.packages[''].dependencies, pkg.dependencies);
const base = 'maczigbee-' + version;
const npmFiles = [
  'bin/maczigbee.js', 'lib/radio.js', 'lib/session.js', 'lib/config.js',
  'lib/sleepy.js', 'lib/sleepy-preload.js', 'lib/pair.js',
  'native/channel.h', 'native/radio.c', 'package.json', 'npm-shrinkwrap.json', 'LICENSE',
  'README.md','SECURITY.md','THIRD_PARTY.md','CONTRIBUTING.md','docs/COMPATIBILITY.md','docs/INSTALL.md',
  'docs/DEVELOPERS.md'
];
const sourceFiles = [...npmFiles, 'test/maczigbee.test.js', 'scripts/release.js', 'scripts/smoke.js',
  'docs/RELEASING.md', 'docs/ALPHA.md', '.gitignore'];
const dist = resolve('dist');
mkdirSync(dist, {recursive:true});
const work = mkdtempSync(join(tmpdir(), 'maczigbee-pack-'));
const source = join(work, base);
const digest = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const output = (cmd, args, cwd = work) => exec(cmd, args, {
  cwd, encoding:'utf8', env: {...process.env, COPYFILE_DISABLE:'1'},
});

try {
  for (const f of sourceFiles) {
    assert(lstatSync(f).isFile(), 'Expected regular file ' + f);
    const content = readFileSync(f, 'utf8');
    if (/\.(js|c|h)$/.test(f)) {
      assert(content.includes('// SPDX-License-Identifier: ' + pkg.license + '\n'), 'Check license in ' + f);
    }
    if (/\/Users\/[^/\s]+\/|\/var\/folders\/|0x[\da-f]{16}\b|-----BEGIN [A-Z ]*PRIVATE KEY-----/i.test(content))
      throw Error('Review potential private content in ' + f);
    const dest = join(source, f);
    mkdirSync(dirname(dest), {recursive:true});
    copyFileSync(f, dest);
  }
  const [pack] = JSON.parse(output('npm', ['pack','--ignore-scripts','--json','--pack-destination',work], source));
  assert.equal(pack.filename, base + '.tgz');
  const npmArchive = join(work, pack.filename);
  const tarList = file => output('tar', ['-tzf', file]).trim().split('\n').filter(x => !x.endsWith('/')).sort();
  assert.deepEqual(tarList(npmArchive), npmFiles.map(f => 'package/' + f).sort());
  const src = base + '-source.tar.gz';
  output('tar', ['--no-xattrs', '--no-mac-metadata', '--uid', '0', '--gid', '0',
    '--uname', 'root', '--gname', 'wheel', '-czf', src, base]);
  assert.deepEqual(tarList(src), sourceFiles.map(f => base + '/' + f).sort());
  for (const archive of [src, npmArchive]) {
    for (const line of output('tar', ['-tvzf', archive]).trim().split('\n')) {
      assert.match(line, /^[-d][rwx-]{9}\s+\d+\s+(root\s+wheel|0\s+0)\s+/, 'Unexpected archive owner or mode');
    }
  }

  const rb = [
    'class Maczigbee < Formula',
    '  desc "Use the built-in radio on compatible Macs as a Zigbee coordinator"',
    '  homepage "' + repo + '"',
    '  url "' + repo + '/releases/download/v' + version + '/' + pack.filename + '"',
    '  version "' + version + '"',
    '  sha256 "' + digest(npmArchive) + '"',
    '  license "' + pkg.license + '"',
    ...(version === '0.1.0-alpha.1' ? ['  revision 1'] : []),
    '',
    '  depends_on arch: :arm64',
    '  depends_on :macos',
    '  depends_on "node@24"',
    '',
    '  def install',
    '    node_bin = Formula["node@24"].opt_bin',
    '    ENV.prepend_path "PATH", node_bin',
    '    system "npm", "install", "--ignore-scripts", *std_npm_args',
    '    (bin/"maczigbee").write_env_script libexec/"bin/maczigbee", PATH: "#{node_bin}:$PATH"',
    '  end',
    '',
    '  def caveats',
    '    "Run maczigbee doctor to check your Mac. Sharing the radio can interrupt Bluetooth."',
    '  end',
    '',
    '  test do',
    '    assert_equal version.to_s, shell_output("#{bin}/maczigbee --version").strip',
    '    assert_match "maczigbee start", shell_output("#{bin}/maczigbee --help")',
    '    assert_match "maczigbee pair", shell_output("#{bin}/maczigbee --help")',
    '  end',
    'end', '',
  ].join('\n');
  writeFileSync(join(work, 'maczigbee.rb'), rb);
  output('/usr/bin/ruby', ['-c', 'maczigbee.rb']);
  const assets = [pack.filename, src, 'maczigbee.rb'];
  const manifest = assets.map(f => digest(join(work, f)) + '  ' + f + '\n').join('');
  writeFileSync(join(work, 'SHA256SUMS'), manifest);
  for (const f of [...assets, 'SHA256SUMS']) copyFileSync(join(work,f), join(dist,f));
  console.log('Verified %d package files and %d source files.', npmFiles.length, sourceFiles.length);
  console.log(manifest);
} finally {
  rmSync(work, {recursive:true, force:true});
}
