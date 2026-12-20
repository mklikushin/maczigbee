#!/usr/bin/env node
// SPDX-License-Identifier: MIT
import {readFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {join, resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {fileURLToPath} from 'node:url';
import {checkIdle, checkInterface, compile, platformCheck} from '../lib/radio.js';
import {checkFirstPair, checkSleepyNetwork, durationMs, port} from '../lib/config.js';

const notes = fileURLToPath(new URL('../docs/COMPATIBILITY.md', import.meta.url));
const {version} = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));
const help = `maczigbee  •  Zigbee2MQTT on a Mac's built-in radio

  maczigbee doctor     Check the Mac and compiler without opening the radio
  maczigbee doctor --json   Print a machine-readable preflight report
  maczigbee pair       First device on an empty network (2 min to join, 4 min total)
  maczigbee start      Run the coordinator with your saved network
  maczigbee build      Compile-check the native helper, then remove it
  maczigbee --version  Print the release version

The shared radio can interrupt Bluetooth. Hardware notes at ${notes}

Options for start and pair
  --port PORT          Local console port (default 8878)
  --data-dir PATH      Dedicated private Zigbee-on-Host state directory

Options for start
  --mqtt-port PORT     Use an existing MQTT broker on 127.0.0.1
  --headless           Disable the web app. Requires --mqtt-port
  --duration SECONDS   Time online (default 900 for ordinary start)
  --sleepy-child       One paired sleeping sensor, requires --duration
  --direct-only        Omit router broadcasts, includes --sleepy-child, requires --duration

Only pair opens joining automatically. Ctrl+C stops the coordinator.`;

async function main() {
  const {positionals, values} = parseArgs({
    allowPositionals: true, options: {
      version: {type: 'boolean', short: 'v'}, help: {type: 'boolean', short: 'h'},
      port: {type: 'string'}, 'mqtt-port': {type: 'string'}, headless: {type: 'boolean'},
      'data-dir': {type: 'string'},
      duration: {type: 'string'}, 'sleepy-child': {type: 'boolean'},
      'direct-only': {type: 'boolean'},
      json: {type: 'boolean'},
    },
  });
  if (values.version) {
    console.log(version);
    return;
  }
  if (values.help || !process.argv.slice(2).length) return console.log(help);
  const [operation] = positionals;
  const pairing = operation === 'pair';
  if (positionals.length !== 1 || !['doctor', 'start', 'build', 'pair'].includes(operation))
    throw Error('Unknown command. See maczigbee --help.');
  if (pairing && Object.keys(values).some(k => !['port','data-dir'].includes(k)))
    throw Error('Pair accepts only --port and --data-dir.');
  if (operation === 'doctor') {
    if (Object.keys(values).some(key => key !== 'json')) throw Error('Doctor accepts only --json.');
    const result = {version, platform: process.platform, arch: process.arch, node:process.versions.node,
      compiler:false, interfacePresent:false, threadServiceIdle:false, radioOpened:false, bluetoothRisk:true};
    let build;
    try {
      platformCheck();
      build = compile();
      result.compiler = true;
      checkInterface(build.exe);
      result.interfacePresent = true;
      checkIdle();
      result.threadServiceIdle = true;
    } catch (error) {
      if (!values.json) throw error;
      result.error = error.message;
      process.exitCode = 1;
    } finally { build?.remove(); }
    if (values.json) return console.log(JSON.stringify(result));
    console.log('Apple silicon · compiler ready · TSI interface present · Apple Thread service idle');
    console.log('Use pair for your first device or start to resume.');
    return;
  }
  if (values.json || (operation === 'build' && Object.keys(values).length)) throw Error('Check command options with --help.');
  if (values.headless && (!values['mqtt-port'] || values.port)) throw Error('Use --headless with --mqtt-port and no --port.');
  if (values['data-dir'] === '') throw Error('Provide a private directory.');
  const webPort = values.headless ? null : port(values.port ?? '8878');
  const duration = pairing ? 240000 : durationMs(values.duration);
  const directOnly = values['direct-only'];
  const sleepy = directOnly || values['sleepy-child'];
  if (sleepy && !duration) throw Error('Use --duration for a sleepy child trial.');
  const mqttPort = values['mqtt-port'] === undefined ? null : port(values['mqtt-port']);
  if (webPort && webPort === mqttPort) throw Error('Use different web and MQTT ports.');
  const dir = resolve(values['data-dir'] ?? join(homedir(), 'Library', 'Application Support', 'maczigbee'));
  process.umask(0o077);
  if (pairing) checkFirstPair(dir);
  if (sleepy) checkSleepyNetwork(dir, directOnly);
  platformCheck();
  const build = compile();
  try {
    if (operation === 'build') return console.log('Native helper compiled.');
    checkInterface(build.exe);
    console.log('Apple silicon · compiler ready · TSI interface present');
    checkIdle();
    const {session} = await import('../lib/session.js');
    console.error('Using the shared radio can interrupt Bluetooth.');
    await session({dir, exe: build.exe, webPort, mqttPort, duration: duration ?? 900000, sleepy, directOnly, pairing});
  } finally {
    build.remove();
  }
}
// A closed pipe must not interrupt an in-progress radio shutdown.
let lostOutput = false;
for (const stream of [process.stdout, process.stderr]) {
  stream.on('error', () => {
    if (lostOutput) return;
    lostOutput = true;
    process.exitCode = 1;
    process.emit('SIGTERM');
  });
}
main().catch(error => {
  console.error(error.code === 'EADDRINUSE' ? 'Port is busy. Choose another with --port.' : error.message);
  process.exitCode = 1;
});
