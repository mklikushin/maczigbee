// SPDX-License-Identifier: MIT
import {spawn, spawnSync} from 'node:child_process';
import {mkdtempSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {once} from 'node:events';
import {setTimeout as sleep} from 'node:timers/promises';
import {encodeSpinelFrame, decodeSpinelFrame, getPackedUInt, writePropertyId, writePropertyb} from 'zigbee-on-host/dist/spinel/spinel.js';
import {decodeHdlcFrame} from 'zigbee-on-host/dist/spinel/hdlc.js';
import {MATCH} from './sleepy.js';

const matchOn = writePropertyb(MATCH, true);
const matchOff = writePropertyb(MATCH, false);

export function platformCheck() {
  if (process.platform !== 'darwin' || process.arch !== 'arm64')
    throw Error('Requires macOS and an arm64 build of Node.js.');
  if (process.getuid() === 0) throw Error('Run as your normal user without sudo.');
  const [major, minor, patch] = process.versions.node.split('.').map(Number);
  if (!(major === 24 || (major === 22 && (minor > 22 || (minor === 22 && patch >= 2)))))
    throw Error('Use Node.js 24 LTS or Node 22.22.2+ on the 22.x line.');
}

export function checkIdle() {
  const check = spawnSync('/usr/bin/pgrep', ['-x', 'threadradiod'], {timeout: 2000, stdio: 'ignore'});
  if (check.status !== 1) throw Error('Apple Thread service active or status unknown. Leave it running and try later.');
}

// Build locally. No install hooks, downloaded executables, privileged helpers or shared caches.
export function compile() {
  const temp = mkdtempSync(join(tmpdir(), 'maczigbee-'));
  const exe = join(temp, 'radio');
  const remove = () => rmSync(temp, {recursive: true, force: true});
  try {
    const source = fileURLToPath(new URL('../native/radio.c', import.meta.url));
    const build = spawnSync('/usr/bin/xcrun', ['clang', '-std=c11', '-D_DARWIN_C_SOURCE',
      '-Wall', '-Wextra', '-O2', '-framework', 'CoreFoundation', '-framework', 'IOKit',
      source, '-o', exe], {stdio: 'inherit', timeout: 60000});
    if (build.status !== 0) throw Error('Build failed. Install Apple Command Line Tools with xcode-select --install.');
    return {exe, remove};
  } catch (error) {
    remove();
    throw error;
  }
}

export function checkInterface(exe) {
  const check = spawnSync(exe, ['--check'], {encoding: 'utf8', timeout: 4000});
  if (check.status !== 0) throw Error(check.stderr?.trim() || 'Cannot check the radio interface.');
}

// Reassemble HDLC after stream fragmentation, including back-to-back flags.
export function frameReader(handle) {
  const buffer = Buffer.alloc(2048);
  let length = 0;
  return chunk => {
    for (const byte of chunk) {
      if (byte === 0x7e) {
        if (length > 1) {
          buffer[length++] = byte;
          const frame = Buffer.from(buffer.subarray(0, length));
          const decoded = decodeHdlcFrame(frame);
          if (decoded.length < 2) throw Error('Truncated radio frame.');
          handle(frame, decoded);
        }
        buffer[0] = byte;
        length = 1;
      } else if (length) {
        if (length >= buffer.length - 1) throw Error('Radio frame too large.');
        buffer[length++] = byte;
      }
    }
  };
}

function send(pipe, frame) {
  if (pipe.destroyed || pipe.writableLength > 65536) throw Error('Local radio pipe stalled.');
  const packet = Buffer.allocUnsafe(frame.length + 2);
  packet.writeUInt16BE(frame.length);
  frame.copy(packet, 2);
  pipe.write(packet);
}

// One request on the idle-check connection. Resolves to null without an answer.
function exchange(pipe, tid, commandId, payload) {
  const request = encodeSpinelFrame({header: {tid, nli: 0, flg: 2}, commandId, payload});
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => settle(null, null), 1250);
    function settle(error, value) {
      clearTimeout(timer);
      pipe.off('data', read);
      pipe.off('close', closed);
      if (error) reject(error);
      else resolve(value);
    }
    const closed = () => settle(Error('Radio helper closed before reporting its status.'));
    const parse = frameReader((_, decoded) => {
      const msg = decodeSpinelFrame(decoded);
      if (msg.header.tid === tid && msg.header.flg === 2 && msg.header.nli === 0) settle(null, msg);
    });
    function read(chunk) { try { parse(chunk); } catch (err) { settle(err); } }
    pipe.on('data', read);
    pipe.once('close', closed);
    // unpipe() pauses the readable side when the driver exits.
    if (pipe.isPaused?.()) pipe.resume();
    try { send(pipe, request.data.subarray(0, request.length)); } catch (err) { settle(err); }
  });
}

// Read back only the boolean properties used by this session.
async function readFlag(pipe, property) {
  const [payload] = writePropertyId(property, 0);
  for (let tid = 1; tid <= 3; tid++) {
    const msg = await exchange(pipe, tid, 2, payload);
    if (!msg) continue;
    if (msg.commandId !== 6 || msg.payload.length !== payload.length + 1 ||
        !msg.payload.subarray(0, payload.length).equals(payload))
      throw Error('Unexpected radio status reply.');
    return msg.payload[payload.length] !== 0;
  }
  throw Error('Built-in radio did not answer the idle check.');
}

// stopping only changes the wording: at shutdown, an active radio is our own.
export async function requireInactive(pipe, verifyStream = false, verifyMatching = false, stopping = false) {
  if (await readFlag(pipe, 32)) throw Error(stopping ?
    'The radio is still on from this session. Restart the Mac before trying again.' :
    'Radio is already active. Leave the coordinator stopped.');
  if (verifyStream && await readFlag(pipe, 55))
    throw Error('The Zigbee data stream is still enabled. Leave the coordinator stopped.');
  if (verifyMatching && await readFlag(pipe, MATCH)) throw Error('Source matching remains active.');
}

// Zigbee on Host switches the radio on first, but only off again if startup
// finished. Finish the job for a radio this session switched on. Writes only
// what still reads as active, once each. The final check decides the result.
async function switchOff(pipe, matching, checkOwner) {
  for (const property of [32, 55, ...(matching ? [MATCH] : [])]) {
    if (!await readFlag(pipe, property)) continue;
    checkOwner();
    await exchange(pipe, 4, 3, writePropertyb(property, false));
  }
}

// OpenThread has one ordinary transmit buffer. Keep subsequent requests in
// order until the matching transmit completion, including on a failed send.
// Zigbee2MQTT owns the Zigbee retry policy. Never resubmit a timed-out send.
// Match OpenThread's default RCP_TX_WAIT_TIME_SECS. This only extends the
// wait for the original send. Never infer delivery from a timer.
export function transmitQueue(write, failed, {timeout = 5000, gap = 10, checkOwner = () => {}} = {}) {
  const pending = [];
  let matchUsed = false;
  let active = 0, timer, spacing, started, closed = false, halted = false, enabled = false;
  const stats = {sent: 0, completed: 0, held: 0, maxWaitMs: 0, noAck: 0, busy: 0,
    otherErrors: 0, aborted: 0, errorCodes: {}, received: 0};
  function halt() {
    halted = true;
    clearTimeout(timer);
    clearTimeout(spacing);
    pending.length = 0;
  }
  function close() {
    halt();
    closed = true;
  }
  function stop(error) {
    if (closed || halted) return;
    halt();
    failed(error);
  }
  function drain() {
    try {
      while (!halted && !active && !spacing && pending.length) {
        const {frame, tid, enqueued, enable, match} = pending.shift();
        if (performance.now() - enqueued >= timeout)
          return stop(Error('Queued request expired. Stopped without sending it.'));
        if (tid) {
          active = tid;
          started = performance.now();
          stats.sent++;
          timer = setTimeout(() => stop(Error('Radio transmit timed out. Stopped without retrying.')), timeout);
        }
        write(frame);
        if (enable) enabled = true;
        if (match) matchUsed = true;
      }
    } catch (error) { stop(error); }
  }
  const outgoing = frameReader((frame, decoded) => {
    const {header, commandId, payload} = decodeSpinelFrame(decoded);
    const tx = commandId === 3 && payload[0] === 113; // PROP_VALUE_SET, STREAM_RAW
    if (header.flg !== 2 || header.nli !== 0 || (tx && !header.tid))
      return stop(Error('Unsupported coordinator request.'));
    // A fault stops all traffic except the driver's owned shutdown operations.
    // Never pass new transmissions, resets, or property enables during teardown.
    if (halted) {
      const shutdown = payload.length === 2 && payload[1] === 0 && (payload[0] === 32 || payload[0] === 55);
      if (!enabled || !header.tid || commandId !== 3 ||
          !(shutdown || (matchUsed && payload.equals(matchOff)))) return;
      checkOwner();
      write(frame);
      return;
    }
    if (pending.length >= 8 || (header.tid && (active === header.tid ||
        pending.some(item => item.id === header.tid))))
      return stop(Error('Radio command backlog. Stopping to avoid overlapping requests.'));
    if (active || spacing) stats.held++;
    const enable = commandId === 3 && payload.length === 2 && payload[0] === 32 && payload[1] === 1;
    const match = commandId === 3 && payload.equals(matchOn);
    pending.push({frame, tid: tx ? header.tid : 0, id: header.tid, enqueued: performance.now(), enable, match});
    drain();
  });
  const incoming = frameReader((_, decoded) => {
    if (halted) return;
    const {header, commandId, payload} = decodeSpinelFrame(decoded);
    if (header.flg === 2 && header.nli === 0 && !header.tid && commandId === 6 && payload[0] === 113)
      stats.received++;
    // Unsolicited reports and unrelated responses cannot release a send.
    if (!active || header.flg !== 2 || header.nli !== 0 || header.tid !== active ||
        commandId !== 6 || payload[0] !== 0 || payload.length < 2) return;
    // LAST_STATUS is a packed integer. A high bit means more bytes follow.
    const [status, offset] = getPackedUInt(payload, 1);
    if (offset > payload.length) return stop(Error('Truncated radio transmit status.'));
    clearTimeout(timer);
    active = 0;
    stats.completed++;
    if (status) stats.errorCodes[status] = (stats.errorCodes[status] ?? 0) + 1;
    if (status === 17) stats.noAck++;
    else if (status === 12 || status === 18) stats.busy++;
    else if (status) stats.otherErrors++;
    // SPINEL_STATUS_STACK_NATIVE__BEGIN + OT_ERROR_ABORT. Keep the
    // original status in both errorCodes and otherErrors, never retry.
    if (status === 0x4000 + 11) stats.aborted++;
    stats.maxWaitMs = Math.max(stats.maxWaitMs, Math.ceil(performance.now() - started));
    spacing = setTimeout(() => { spacing = null; drain(); }, gap);
  });
  const feed = reader => chunk => {
    if (!closed) {
      try { reader(chunk); } catch (error) {
        if (halted) close();
        else stop(error);
      }
    }
  };
  return {outgoing: feed(outgoing), incoming: feed(incoming), halt, close, stats, get matchUsed() { return matchUsed; }, get enabled() { return enabled; }};
}

export async function openRadio(exe, failed, checkOwner = checkIdle) {
  checkOwner();
  // Terminal Ctrl-C goes to the supervisor first. The helper is still bound to
  // the lifetime of its control pipe and exits on EOF.
  const helper = spawn(exe, [], {detached: true, stdio: ['ignore', 'ignore', 'inherit', 'pipe']});
  const pipe = helper.stdio[3];
  let closing = false, queue, connectedPeer, progress;
  const fatal = err => {
    queue?.close();
    if (!closing) failed(err);
  };
  helper.on('error', fatal);
  helper.once('exit', () => fatal(Error('Radio helper exited.')));
  pipe.on('error', fatal);
  const close = async () => {
    closing = true;
    clearInterval(progress);
    queue?.close();
    if (queue) {
      pipe.unpipe(connectedPeer);
      pipe.off('data', queue.incoming);
      console.log('Radio statistics', queue.stats);
      if (!pipe.destroyed && helper.exitCode === null && !helper.signalCode) {
        try {
          checkOwner();
          if (queue.enabled) await switchOff(pipe, queue.matchUsed, checkOwner);
          await requireInactive(pipe, true, queue.matchUsed, true);
          console.log('Radio shutdown verified.');
        } catch (error) {
          console.error('Radio shutdown unconfirmed.', error.message);
          process.exitCode = 1;
        }
      }
    }
    pipe.end();
    if (helper.exitCode === null && !helper.signalCode) {
      await Promise.race([once(helper, 'exit').catch(() => {}), sleep(1200, null, {ref: false})]);
      if (helper.exitCode === null && !helper.signalCode) helper.kill();
    }
  };
  try {
    await sleep(250);
    await requireInactive(pipe);
    checkOwner();
  } catch (err) {
    await close();
    throw err;
  }
  return {
    close,
    halt() { queue?.halt(); },
    connect(peer) {
      connectedPeer = peer;
      queue = transmitQueue(frame => send(pipe, frame), failed, {checkOwner});
      progress = setInterval(() => console.log('Radio statistics', JSON.stringify(queue.stats)), 60000);
      progress.unref();
      peer.on('data', queue.outgoing);
      pipe.on('data', queue.incoming);
      pipe.pipe(peer);
    },
  };
}
