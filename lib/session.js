// SPDX-License-Identifier: MIT
import {createRequire} from 'node:module';
import {spawn, spawnSync} from 'node:child_process';
import {createServer} from 'node:net';
import {createInterface} from 'node:readline';
import {once} from 'node:events';
import {setTimeout as sleep} from 'node:timers/promises';
import {Aedes} from 'aedes';
import {checkFirstPair, environment, ensureNetwork, lockNetwork} from './config.js';
import {firstPair} from './pair.js';
import {checkIdle, openRadio} from './radio.js';

const entry = createRequire(import.meta.url).resolve('zigbee2mqtt');
const host = '127.0.0.1';

async function listen(server, port = 0) {
  server.listen(port, host);
  await once(server, 'listening');
  return server.address().port;
}

export async function localBroker(onError) {
  const broker = await Aedes.createBroker();
  const server = createServer(broker.handle);
  const clients = new Set();
  server.on('connection', socket => {
    clients.add(socket);
    socket.once('close', () => clients.delete(socket));
  });
  const close = async () => {
    if (server.listening) server.close();
    for (const socket of clients) socket.destroy();
    await new Promise(resolve => broker.close(resolve));
  };
  try {
    const port = await listen(server);
    server.on('error', onError);
    return {port, close, address: server.address().address, pair: fail => firstPair(broker, fail)};
  } catch (error) {
    await close();
    throw error;
  }
}

export function isChildSocket(pid, socket) {
  const result = spawnSync('/usr/sbin/lsof',
    ['-anP', '-p', String(pid), '-iTCP', '-sTCP:ESTABLISHED', '-Fn'],
    {encoding: 'utf8', timeout: 3000});
  const expected = 'n' + host + ':' + socket.remotePort + '->' + host + ':' + socket.localPort;
  return result.status === 0 && result.stdout.split('\n').includes(expected);
}

function bluetoothService() {
  const check = spawnSync('/usr/bin/pgrep', ['-x', 'bluetoothd'], {encoding: 'utf8', timeout: 1500});
  if (check.status !== 0 || !/^\d+$/.test(check.stdout.trim()))
    throw Error('Bluetooth service unavailable. Leave the radio stopped.');
  return check.stdout.trim();
}

async function stopChild(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode) return;
  const exit = once(child, 'exit').catch(() => {});
  child.kill('SIGTERM');
  // The controller stops Green Power and ordinary joining before driver.stop.
  // Each broadcast can take the driver's 10 s timeout after traffic is halted.
  await Promise.race([exit, sleep(32000, null, {ref: false})]);
  if (child.exitCode === null && !child.signalCode) {
    child.kill('SIGKILL');
    await exit;
  }
}

export function onlineDeadline(duration, finish) {
  let timer, expires;
  const check = () => {
    if (expires !== undefined && Date.now() >= expires) finish();
  };
  return {
    start() {
      if (!duration || expires !== undefined) return;
      expires = Date.now() + duration;
      timer = setTimeout(finish, duration);
      console.log('Scheduled shutdown at ' + new Date(expires).toISOString());
    },
    check,
    cancel() { clearTimeout(timer); expires = undefined; },
  };
}

// Explains a startup error without repeating upstream text, which may include
// device IDs and network data. Only fixed wording and status names get through.
export function startupReason(line) {
  const status = /\bFailed with status=([A-Z][A-Z0-9_]*|undefined)/.exec(line)?.[1];
  if (status) return 'The radio rejected a startup command (' + (status === 'undefined' ? 'unknown status' : status) + ').';
  if (/SPINEL\[tid=\d+\] Timeout after/.test(line)) return 'The radio did not answer a startup command.';
  if (line.includes('Reset timeout after')) return 'The radio did not confirm its reset.';
  if (/HDLC (parsing error|frame too long)|Invalid Packed UInt/.test(line)) return 'The radio sent a reply that could not be read.';
  return null;
}

export async function session({dir, exe, webPort, mqttPort, duration, sleepy, directOnly, pairing}) {
  let pair, pairError, unlock, configurationFailed = false, startupFault;
  if (pairing && (mqttPort || sleepy || !duration)) throw Error('Pair requires a timed session with its own broker.');
  let broker, listener, child, radio, peer, deadline, monitor;
  let ending = false, finish;
  const done = new Promise(resolve => { finish = resolve; });
  const end = reason => {
    if (ending) return;
    ending = true;
    if (reason) radio?.halt();
    finish(reason);
  };
  async function checkResult() {
    const failure = await done;
    if (failure) throw failure;
  }
  const signal = () => {
    if (ending) console.error('Already stopping. Wait for the radio shutdown check.');
    end(null);
  };
  const limit = onlineDeadline(duration, signal);
  const signals = ['SIGTERM', 'SIGINT', 'SIGHUP'];
  for (const name of signals) process.on(name, signal);
  try {
    unlock = lockNetwork(dir);
    if (webPort) {
      const probe = createServer();
      await listen(probe, webPort);
      await new Promise(resolve => probe.close(resolve));
    }
    const bluetooth = bluetoothService();
    const checkOwner = () => {
      if (bluetoothService() !== bluetooth) throw Error('Bluetooth restarted. Stopping the coordinator.');
      checkIdle();
    };
    radio = await openRadio(exe, end, checkOwner);
    if (ending) return await checkResult();
    if (pairing) checkFirstPair(dir);
    ensureNetwork(dir);
    if (!mqttPort) {
      broker = await localBroker(end);
      mqttPort = broker.port;
    }
    listener = createServer({pauseOnConnect: true});
    const localPort = await listen(listener);
    listener.on('error', end);
    listener.on('connection', socket => {
      if (ending || peer || !child?.pid || !isChildSocket(child.pid, socket)) {
        socket.destroy();
        return;
      }
      peer = socket;
      listener.close();
      socket.setNoDelay(true);
      socket.on('error', end);
      socket.once('close', () => end(Error('Zigbee2MQTT disconnected.')));
      radio.connect(socket);
      socket.resume();
    });
    if (ending) return await checkResult();
    checkOwner();
    console.log('Starting Zigbee2MQTT with the built-in radio…');
    // Give the supervisor control over shutdown order when the terminal closes.
    const args = sleepy ? ['--import', new URL('./sleepy-preload.js', import.meta.url).href, entry] : [entry];
    child = spawn(process.execPath, args, {cwd: dir, detached: true,
      env: environment(dir, localPort, mqttPort, webPort, directOnly),
      stdio: sleepy ? ['ignore', 'pipe', 'pipe', 'ipc'] : ['ignore', 'pipe', 'pipe']});
    if (sleepy) child.on('message', message => {
      if (message?.sleepyFault) end(Error('Single-child radio check failed. Stopping.'));
      if (message?.sleepy && Object.entries(message.sleepy).every(([k, v]) =>
          /^[a-zA-Z]+$/.test(k) && Number.isSafeInteger(v)))
        console.log('Child statistics', JSON.stringify(message.sleepy));
    });
    child.once('error', end);
    child.once('exit', (code, reason) => end(Error('Zigbee2MQTT stopped (' + (reason ?? code) + ').')));
    deadline = setTimeout(() => end(Error('Coordinator startup timed out. Check the radio, broker and web port.')), pairing ? 90000 : 40000);
    // Restrict output to status. Upstream logs may include device IDs and network data.
    for (const stream of [child.stdout, child.stderr]) {
      const lines = createInterface({input: stream});
      lines.on('line', line => {
        // The cause follows the failure line. Shutdown leaves time to read it.
        const why = startupFault && startupReason(line);
        if (why) {
          startupFault.message += ' ' + why;
          startupFault = undefined;
        }
        if (line.includes('Zigbee2MQTT started!')) {
          if (ending || !deadline) return;
          clearTimeout(deadline);
          deadline = undefined;
          limit.start();
          console.log('Coordinator online. Keep this process running. Press Ctrl+C to stop.');
          if (webPort) console.log('Open http://127.0.0.1:' + webPort + '/');
          if (pairing) pair = broker.pair(error => { pairError = error; signal(); });
        } else if (!pairing && line.includes('Successfully interviewed')) {
          console.log('A device completed pairing.');
        } else if (line.includes('Successfully configured')) {
          configurationFailed = false;
          console.log('Device configured.');
        } else if (line.includes('Failed to configure')) {
          configurationFailed = true;
          console.error('Device configuration failed. Keep it nearby and check reporting in Zigbee2MQTT.');
        } else if (deadline && line.includes('EADDRINUSE')) {
          end(Error('Web console port already in use. Choose a different --port.'));
        } else if (deadline && /YAMLException|Configuration is not valid|configuration is invalid/i.test(line)) {
          end(Error('Zigbee2MQTT rejected configuration.yaml. Preserve the network folder before repairing it.'));
        } else if (line.includes('Failed to connect to MQTT') || line.includes('MQTT failed to connect')) {
          end(Error('Local MQTT connection failed.'));
        } else if (line.includes('Error while starting zigbee-herdsman')) {
          startupFault = Error('Zigbee2MQTT could not start the coordinator.');
          end(startupFault);
        }
      });
    }
    monitor = setInterval(() => {
      try { checkOwner(); limit.check(); } catch (error) { end(error); }
    }, 2000);
    await checkResult();
    if (pairError) throw pairError;
    if (pairing && !pair?.complete) throw Error('Pairing incomplete. Check saved devices before retrying.');
    if (pairing && configurationFailed) throw Error('Device joined but configuration failed. Resume with start and inspect reporting.');
  } finally {
    ending = true;
    pair?.stop();
    limit.cancel();
    clearTimeout(deadline);
    clearInterval(monitor);
    if (listener?.listening) listener.close();
    // Keep the transport alive until Zigbee2MQTT flushes its state and releases the PHY.
    if (radio) console.log('Stopping safely. Keep this terminal open for the radio check (up to 40 seconds).');
    try {
      await stopChild(child);
      peer?.destroy();
      await radio?.close();
    } finally {
      try { await broker?.close(); }
      finally {
        for (const name of signals) process.off(name, signal);
        if (!child?.pid || child.exitCode !== null || child.signalCode) unlock?.();
      }
    }
  }
}
