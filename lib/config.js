// SPDX-License-Identifier: MIT
import {randomBytes} from 'node:crypto';
import {lstatSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {load} from 'js-yaml';
import {readTLVs} from 'zigbee-on-host/dist/zigbee-stack/save-serializer.js';
import {decodeMACCapabilities} from 'zigbee-on-host/dist/zigbee/mac.js';

// A poll test must never create a network or open the radio for an
// unsupported topology. The child checks the live table again on startup.
export function checkSleepyNetwork(dir, directOnly = false) {
  try {
    for (const name of ['', 'configuration.yaml', 'zoh_config.json', 'zoh.save']) {
      const st = lstatSync(join(dir, name));
      if (!(name ? st.isFile() : st.isDirectory()) || st.uid !== process.getuid() || (st.mode & 0o077))
        throw Error();
    }
    const {deviceEntries} = readTLVs(readFileSync(join(dir, 'zoh.save')));
    const [child] = deviceEntries;
    if (deviceEntries.length === 1 && child.authorized && child.neighbor && child.capabilities) {
      const caps = decodeMACCapabilities(child.capabilities);
      if (!caps.rxOnWhenIdle && (!directOnly || caps.deviceType === 0)) return;
    }
  } catch { /* Avoid printing private state or paths. */ }
  throw Error('A sleepy child test requires a private saved network with one paired sleeping sensor.');
}

const lockFile = '.maczigbee.lock';
const networkFiles = dir => readdirSync(dir).filter(name => name !== '.DS_Store' && name !== lockFile);

// Never steal a lock from an unclean shutdown. A detached child may still
// be flushing state even after the parent process is gone.
export function lockNetwork(dir) {
  privateDirectory(dir);
  const file = join(dir, lockFile);
  const content = JSON.stringify({pid:process.pid, instance:randomBytes(12).toString('hex')});
  try {
    writeFileSync(file, content, {flag:'wx', mode:0o600});
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    throw Error('Network folder already locked. Check for a running coordinator. See the recovery steps in README.md.');
  }
  return () => {
    if (readFileSync(file,'utf8') === content) unlinkSync(file);
  };
}

// Pairing must never add a device to an existing installation implicitly.
// A cancelled first run with only a coordinator can be resumed.
export function checkFirstPair(dir) {
  let entries;
  try {
    const st = lstatSync(dir);
    if (!st.isDirectory() || st.uid !== process.getuid() || (st.mode & 0o077))
      throw Error('Use a private network directory you own (mode 700).');
    entries = networkFiles(dir);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  if (!entries.length) return;
  try {
    const pristine = entries.length === 2;
    const required = ['configuration.yaml','zoh_config.json'];
    if (!pristine) required.push('zoh.save','database.db');
    for (const name of required) {
      const st = lstatSync(join(dir, name));
      if (!st.isFile() || st.uid !== process.getuid() || (st.mode & 0o077)) throw Error();
    }
    const raw = readFileSync(join(dir, 'configuration.yaml'), 'utf8');
    if (pristine && raw === JSON.stringify(defaultConfig(), null, 2) + '\n' &&
        /^0x02[0-9a-f]{14}$/.test(JSON.parse(readFileSync(join(dir,'zoh_config.json'),'utf8')).eui64)) return;
    const settings = load(raw);
    const db = readFileSync(join(dir, 'database.db'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    if (settings?.serial?.adapter === 'zoh' && settings.version === 5 && !settings.permit_join &&
        settings.mqtt?.base_topic === 'zigbee2mqtt' && !settings.mqtt?.user && !settings.mqtt?.password &&
        db.length === 1 && db[0].type === 'Coordinator' &&
        !readTLVs(readFileSync(join(dir,'zoh.save'))).deviceEntries.length) return;
  } catch { /* Do not print contents or identities from a private network. */ }
  throw Error('Pair is for an empty network. Keep your saved data. Use start to resume or choose a new --data-dir.');
}

export function port(value) {
  if (!/^[1-9]\d{0,4}$/.test(value) || Number(value) > 65535)
    throw Error('Choose a port between 1 and 65535.');
  return Number(value);
}

export function durationMs(seconds) {
  if (seconds === undefined) return null;
  // Node's timer is a signed 32-bit count of milliseconds.
  if (!/^[1-9]\d{0,6}$/.test(seconds) || Number(seconds) * 1000 > 2147483647)
    throw Error('Duration must be a whole number of seconds between 1 and 2147483.');
  return Number(seconds) * 1000;
}

function create(file, contents) {
  try {
    writeFileSync(file, JSON.stringify(contents, null, 2) + '\n', {flag: 'wx', mode: 0o600});
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    const st = lstatSync(file);
    if (!st.isFile() || st.uid !== process.getuid() || st.mode & 0o077)
      throw Error('An existing network file is not private. Check its ownership and permissions.');
  }
}

function privateDirectory(dir) {
  mkdirSync(dir, {recursive: true, mode: 0o700});
  const info = lstatSync(dir);
  if (!info.isDirectory() || info.uid !== process.getuid() || info.mode & 0o077)
    throw Error('Choose a dedicated, private network folder you own (mode 700).');
}

function defaultConfig() {
  return {
    version: 5,
    homeassistant: {enabled: false},
    frontend: {enabled: true, host: '127.0.0.1', port: 8878},
    mqtt: {server: 'mqtt://127.0.0.1:0', base_topic: 'zigbee2mqtt', version: 4},
    serial: {adapter: 'zoh', port: 'tcp://127.0.0.1:0'},
    advanced: {network_key: 'GENERATE', pan_id: 'GENERATE', ext_pan_id: 'GENERATE',
      channel: 15, last_seen: 'ISO_8601', log_output: ['console'], log_level: 'info',
      cache_state_send_on_startup: false},
    ota: {disable_automatic_update_check: true},
  };
}

export function ensureNetwork(dir) {
  privateDirectory(dir);
  const config = join(dir, 'configuration.yaml');
  const names = networkFiles(dir);
  if (names.length && (!names.includes('configuration.yaml') || !names.includes('zoh_config.json')))
    throw Error('Incomplete network folder. Restore the entire saved directory before starting.');
  create(config, defaultConfig());
  let settings;
  try { settings = load(readFileSync(config, 'utf8')); }
  catch { throw Error('Could not parse the saved Zigbee configuration. Keep your original files.'); }
  if (settings?.serial?.adapter !== 'zoh' || settings.permit_join || settings.version !== 5)
    throw Error('This is not a closed Zigbee-on-Host v5 configuration. Choose a separate directory.');
  create(join(dir, 'zoh_config.json'), {eui64: '0x02' + randomBytes(7).toString('hex')});
}

export function environment(dir, radioPort, brokerPort, webPort, directOnly = false) {
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
    !k.startsWith('ZIGBEE2MQTT_') && k !== 'Z2M_WATCHDOG'));
  return {...base,
    MACZIGBEE_DIRECT_ONLY: directOnly ? '1' : '0',
    ZIGBEE2MQTT_DATA: dir,
    ZIGBEE2MQTT_CONFIG_ADVANCED_ADAPTER_CONCURRENT: '1',
    ZIGBEE2MQTT_CONFIG_SERIAL_PORT: 'tcp://127.0.0.1:' + port(radioPort),
    ZIGBEE2MQTT_CONFIG_MQTT_SERVER: 'mqtt://127.0.0.1:' + port(brokerPort),
    ZIGBEE2MQTT_CONFIG_FRONTEND_ENABLED: String(Boolean(webPort)),
    ZIGBEE2MQTT_CONFIG_FRONTEND_HOST: '127.0.0.1',
    ZIGBEE2MQTT_CONFIG_FRONTEND_PORT: String(webPort || 8878),
  };
}
