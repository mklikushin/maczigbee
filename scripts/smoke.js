// SPDX-License-Identifier: MIT
import {createServer} from 'node:http';
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdirSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {fileURLToPath} from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const {version} = JSON.parse(readFileSync(join(root, 'package.json')));
const name = 'maczigbee-' + version + '.tgz';
const scratch = mkdtempSync(join(tmpdir(), 'maczigbee-install-'));
const prefix = join(scratch, 'prefix');
const asset = readFileSync(join(root, 'dist', name));
const sums = readFileSync(join(root, 'dist', 'SHA256SUMS'),'utf8');
const run = async (cmd, args, cwd = scratch) => {
  try {
    return (await promisify(execFile)(cmd,args,{cwd,timeout:120000,maxBuffer:2**20})).stdout.trim();
  } catch (err) {
    throw Error(cmd + ' failed: ' + (err.stderr || err.message).slice(-1200));
  }
};
const server = createServer((req,res) => {
  if (req.url === '/' + name) res.end(asset);
  else res.writeHead(404).end();
});
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port + '/' + name;
  await run('curl', ['-fsS','--noproxy','127.0.0.1', '-o',name,url]);
  const sha = createHash('sha256').update(readFileSync(join(scratch,name))).digest('hex');
  assert(sums.split('\n').includes(sha + '  ' + name));
  const rb = readFileSync(join(root,'dist','maczigbee.rb'),'utf8');
  assert(rb.includes('sha256 "' + sha + '"'));
  assert(rb.includes('/v' + version + '/' + name + '"'));
  assert(rb.includes('(bin/"maczigbee").write_env_script libexec/"bin/maczigbee"'),
    'The Homebrew launcher must be installed at bin/maczigbee');
  console.log('Loopback download, package checksum and Homebrew checksum agree.');
  await run('npm', ['install','--prefix',prefix,'--global','--ignore-scripts','--no-audit','--no-fund','./' + name]);
  const exe = join(prefix, 'bin', 'maczigbee');
  assert.equal(await run(exe, ['--version']), version);
  assert.match(await run(exe, ['--help']), /maczigbee start/);
  assert.match(await run(exe, ['--help']), /maczigbee pair/);
  assert.match(await run(exe, ['--help']), /maczigbee doctor --json/);
  assert.match(rb, /"install", "--ignore-scripts"/);
  const installed = JSON.parse(readFileSync(join(prefix, 'lib/node_modules/maczigbee/package.json')));
  assert.equal(installed.publishConfig.tag, 'alpha');
  assert.equal(installed.license, 'MIT');
  assert.match(rb, /license "MIT"/);
  assert.match(await run(exe, ['--help']), /interrupt Bluetooth/);
  // Unsupported Macs can still build and inspect the package.
  const result = await promisify(execFile)(exe, ['doctor','--json'], {cwd:scratch,timeout:30000})
    .catch(error => { if (error.code === 1 && error.stdout) return error; throw error; });
  const preflight = JSON.parse(result.stdout);
  assert.equal(result.code ?? 0, preflight.error ? 1 : 0);
  assert.equal(preflight.radioOpened, false);
  assert.equal(preflight.bluetoothRisk, true);
  assert.equal(preflight.version, version);
  assert.match(await run(exe, ['build']), /compiled/);
  console.log('Installed package passed version, help and native compilation checks.');
  const src = join(scratch, 'source');
  mkdirSync(src);
  await run('tar', ['-xzf',join(root,'dist','maczigbee-'+version+'-source.tar.gz'),'--strip-components=1','-C',src]);
  await run('npm',['ci','--ignore-scripts','--no-fund','--no-audit'],src);
  await run('npm',['test'],src);
  console.log('Clean source install and tests passed.');
} finally {
  server.close();
  rmSync(scratch, {recursive:true, force:true});
}
