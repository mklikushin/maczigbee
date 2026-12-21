// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import {chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {EventEmitter, once} from 'node:events';
import {spawn, spawnSync} from 'node:child_process';
import {connect, createServer} from 'node:net';
import {Duplex, PassThrough} from 'node:stream';
import {encodeSpinelFrame, writePropertyb} from 'zigbee-on-host/dist/spinel/spinel.js';
import {MACHandler} from 'zigbee-on-host/dist/zigbee-stack/mac-handler.js';
import {NWKHandler} from 'zigbee-on-host/dist/zigbee-stack/nwk-handler.js';
import {serializeDeviceEntry, writeTLV} from 'zigbee-on-host/dist/zigbee-stack/save-serializer.js';
import {processFrame} from 'zigbee-on-host/dist/zigbee-stack/frame.js';
import {encodeMACFrame, encodeMACFrameZigbee} from 'zigbee-on-host/dist/zigbee/mac.js';
import {attachSleepy, installDirectOnly, MATCH} from '../lib/sleepy.js';
import {checkFirstPair, checkSleepyNetwork, durationMs, environment, ensureNetwork, lockNetwork, port} from '../lib/config.js';
import {firstPair} from '../lib/pair.js';
import {compile, frameReader, openRadio, requireInactive, transmitQueue} from '../lib/radio.js';
import {setTimeout as sleep} from 'node:timers/promises';
import {isChildSocket, localBroker, onlineDeadline, session, startupReason} from '../lib/session.js';

function fixture(tid, active) {
  const encoded = encodeSpinelFrame({header:{flg: 2, nli: 0, tid}, commandId: 6, payload:Buffer.of(32, active)});
  return Buffer.from(encoded.data.subarray(0, encoded.length));
}

test('fragmented and coalesced frames survive every split', () => {
  const a = fixture(1, 0), b = fixture(2, 1);
  for (const wire of [Buffer.concat([a, b]), Buffer.concat([a, b.subarray(1)])]) {
    for (let i = 0; i <= wire.length; i++) {
      const result = [];
      const read = frameReader(frame => result.push(frame));
      read(wire.subarray(0, i));
      read(wire.subarray(i));
      assert.deepEqual(result, [a, b]);
    }
  }
});

test('discard damaged or oversized commands before the helper', () => {
  const read = frameReader(() => assert.fail('unexpected frame'));
  const bad = fixture(1, 0);
  bad[2] ^= 1;
  assert.throws(() => read(bad), /HDLC/);
  assert.throws(() => frameReader(() => {})(Buffer.concat([Buffer.of(126),Buffer.alloc(2070)])), /too large/);
});

test('check the PHY without changing anything and reject a busy radio', async () => {
  for (const value of [0, 1]) {
    const socket = new EventEmitter();
    socket.write = packet => {
      assert.equal(packet.readUInt16BE(), packet.length - 2);
      assert.deepEqual([...packet.subarray(2,6)], [126, 129, 2, 32]);
      socket.emit('data', fixture(7,0));
      socket.emit('data', fixture(1,value));
    };
    if (value) {
      await assert.rejects(requireInactive(socket), /already active/);
      await assert.rejects(requireInactive(socket, true, false, true), /still on from this session/);
    }
    else await requireInactive(socket);
    assert.equal(socket.listenerCount('data'), 0);
  }
});

test('shutdown reads resume after Zigbee2MQTT disconnects', {timeout: 1000}, async t => {
  const pipe = new Duplex({
    read() {},
    write(packet, encoding, done) {
      this.push(message(1, 6, packet[5], 0));
      done();
    },
  });
  t.after(() => pipe.destroy());
  pipe.pause();
  await requireInactive(pipe, true);
  assert.equal(pipe.listenerCount('data'), 0);
});

test('shutdown confirmation checks for both a disabled PHY and a disabled stream', async () => {
  for (const stillStreaming of [0, 1]) {
    const pipe = new EventEmitter();
    const queries = [];
    pipe.write = packet => {
      const property = packet[5];
      queries.push(property);
      pipe.emit('data', message(1, 6, property, property === 55 ? stillStreaming : 0));
    };
    if (stillStreaming) await assert.rejects(requireInactive(pipe, true), /stream is still enabled/);
    else await requireInactive(pipe, true);
    assert.deepEqual(queries, [32, 55]);
    assert.equal(pipe.listenerCount('data'), 0);
  }
});

// Only synthetic headers for the scheduler. These are never sent to a device.
function message(tid, commandId, ...body) {
  const encoded = encodeSpinelFrame({header: {flg: 2, nli: 0, tid}, commandId, payload: Buffer.from(body)});
  return Buffer.from(encoded.data.subarray(0, encoded.length));
}

test('restore and verify matching only if enabled by this session', async () => {
  const on = writePropertyb(MATCH, true), off = writePropertyb(MATCH, false);
  for (const owned of [false, true]) {
    const writes = [];
    const q = transmitQueue(frame => writes.push(frame), assert.fail);
    q.outgoing(message(1, 3, 32, 1));
    if (owned) q.outgoing(message(2, 3, ...on));
    q.halt();
    q.outgoing(message(3, 3, ...on));
    q.outgoing(message(4, 3, ...off));
    assert.equal(q.matchUsed, owned);
    assert.equal(writes.length, owned ? 3 : 1);
    q.close();
    const pipe = new EventEmitter();
    pipe.write = packet => pipe.emit('data', packet[5] === off[0] ?
      message(1, 6, ...(owned ? on : off)) : message(1, 6, packet[5], 0));
    if (owned) await assert.rejects(requireInactive(pipe, true, true), /matching remains active/);
    else await requireInactive(pipe, true, true);
  }
});

function fakeChild(errors = []) {
  const frames = [], modes = [], queue = [];
  const context = {
    netParams:{panId:7, eui64:8n}, macNoACKs:new Map(), pendingAssociations:new Map(),
    trustCenterPolicies:{allowJoins:false},
    deviceTable:new Map([[9n, {address16:4, authorized:true, neighbor:true, capabilities:{deviceType:0, rxOnWhenIdle:false}}]]),
    address16ToAddress64:new Map([[4,9n]]), indirectTransmissions:new Map([[9n, queue]]),
  };
  const macHandler = new MACHandler(context, {
    async onSendFrame(frame) {
      frames.push(frame);
      if (errors.length) throw Error('Transmission failed', {cause:errors.shift()});
    },
    onMarkRouteSuccess() {}, onMarkRouteFailure() {},
  }, 17);
  const driver = {
    context, macHandler, nwkHandler:{processRejoinReq() {}}, apsHandler:{processFrame() {}, sendACK:() => add(1)},
    onStreamRawFrame(header) { return macHandler.processDataReq(null, 0, header); },
    async getProperty(id) { return {commandId:6,payload:writePropertyb(id, modes.at(-1) ?? false)}; },
    async setProperty(body) { modes.push(Boolean(body.at(-1))); },
    async stop() {},
  };
  const poll = (flags, pan = 7, sequenceNumber = 1) =>
    driver.onStreamRawFrame({sequenceNumber,source16:4, destination16:0, destinationPANId:pan}, {flags});
  const packet = (seq, more) => encodeMACFrameZigbee({
    frameControl:{frameType:1, destAddrMode:2, sourceAddrMode:2, framePending:more,
      panIdCompression:true, ackRequest:true, frameVersion:0},
    sequenceNumber:seq,destinationPANId:7,destination16:4,source16:0,
  }, Buffer.of(0, 1, seq));
  const add = seq => macHandler.sendFrame(seq, packet(seq, !!queue.length), 4);
  return {driver, queue, frames, modes, add, poll, packet};
}

test('direct mode omits only router maintenance and stops on a topology change', async () => {
  const {driver} = fakeChild();
  const nwk = driver.nwkHandler, calls = [];
  nwk.sendLinkStatus = () => calls.push('links');
  nwk.sendRouteReq = (...args) => calls.push(args);
  const child = driver.context.deviceTable.get(9n);
  child.capabilities.deviceType = 1;
  assert.throws(() => installDirectOnly(driver, assert.fail), /closed network/);
  child.capabilities.deviceType = 0;
  driver.context.trustCenterPolicies.allowJoins = true;
  assert.throws(() => installDirectOnly(driver, assert.fail), /closed network/);
  driver.context.trustCenterPolicies.allowJoins = false;
  await nwk.sendLinkStatus([]);
  await nwk.sendRouteReq(1, 0xfffc);
  installDirectOnly(driver, () => calls.push('stop'));
  await nwk.sendLinkStatus([]);
  await nwk.sendRouteReq(1, 0xfffc);
  await nwk.sendRouteReq(0, 4);
  await nwk.sendRouteReq(1, 0xfffc, 9n);
  driver.context.deviceTable.set(10n, {});
  await nwk.sendLinkStatus([]);
  await nwk.sendRouteReq(1, 0xfffc);
  assert.deepEqual(calls, ['links', [1,0xfffc], [0,4], [1,0xfffc,9n], 'stop']);
  await driver.stop();
});

test('the pinned network handler skips its startup broadcasts only in direct mode', async () => {
  for (const direct of [false, true]) {
    const {driver} = fakeChild();
    driver.context.sourceRouteTable = new Map();
    driver.context.deviceTable.get(9n).recentLQAs = [];
    const nwk = driver.nwkHandler = new NWKHandler(driver.context, driver.macHandler, {});
    const commands = [];
    nwk.sendCommand = async command => commands.push(command);
    if (direct) installDirectOnly(driver, assert.fail);
    try {
      await nwk.start();
      assert.deepEqual(commands, direct ? [] : [8,1]);
      await nwk.sendRouteReq(0, 4);
      assert.equal(commands.at(-1), 1);
    } finally {
      nwk.stop();
      await driver.stop();
    }
  }
});

test('only complete climate reports from our child refresh each field, including identical values', async () => {
  const {driver} = fakeChild();
  const events = [];
  const stats = await attachSleepy(driver, message => events.push(message), assert.fail);
  const report = (clusterId, data, source16 = 4) => driver.apsHandler.processFrame(
    Buffer.from(data), {}, {source16}, {frameControl:{frameType:0}, profileId:260, clusterId});
  const temp = [0x18,1,10,0,0,0x29,3,8];
  report(1026, temp, 3);
  report(1026, temp.slice(0,-1));
  report(1026, [0x18,1,1,0,0,0,0x29,3,8]);
  report(1027, temp);
  assert.equal(events.length, 1);
  report(1026, temp);
  report(1026, [0x18,2,...temp.slice(2)]);
  report(1029, [0x18,3,10,0,0,0x21,20,15]);
  report(1027, [0x1c,0x86,0x12,4,10,4,0,0x2b,1,2,3,4]);
  assert.equal(events.length, 5);
  assert.deepEqual([stats.temperatureReports,stats.humidityReports,stats.pressureReports], [2,1,1]);
  assert.ok(stats.temperatureLast && stats.humidityLast && stats.pressureLast);
  await driver.stop();
});

test('use the real indirect queue and set frame pending at delivery, preserving order and FCS', async () => {
  const {driver, frames, modes, add, poll, packet} = fakeChild();
  const stats = await attachSleepy(driver, () => {}, assert.fail);
  await poll(0);
  assert.equal(frames.length, 0);
  await add(1);
  await add(2);
  await poll(16, 8);
  assert.equal(frames.length, 0);
  await poll(16);
  await poll(0);
  assert.equal(frames.length, 1);
  await poll(16);
  assert.deepEqual(frames, [packet(1,true),packet(2,false)]);
  assert.equal(stats.held, 1);
  assert.equal(stats.corrected, 2);
  assert.equal(stats.delivered, 2);
  await driver.stop();
  assert.deepEqual(modes, [true, false, true, false]);
  assert.equal(stats.restored, 1);
});

test('count empty poll hints before and after source matching without sending data', async () => {
  const {driver, modes, frames, poll} = fakeChild();
  const stats = await attachSleepy(driver, () => {}, assert.fail, 3);
  await poll(16);
  await poll(16);
  assert.equal(modes.length, 0);
  await poll(16);
  await poll(0);
  assert.deepEqual(modes, [true]);
  assert.deepEqual([stats.baselinePending,stats.emptyPending,stats.empty], [3,3,4]);
  assert.deepEqual(frames, []);
  await driver.stop();
});

test('a full MAC poll drains a queued response without inventing ACKs or touching other children', async () => {
  const {driver, frames, add, packet} = fakeChild();
  driver.onStreamRawFrame = raw => processFrame(raw, driver.context, driver.macHandler,
    driver.nwkHandler, {}, driver.apsHandler);
  const request = source16 => encodeMACFrame({
    frameControl:{frameType:3, destAddrMode:2, sourceAddrMode:2, framePending:false,
      panIdCompression:true, ackRequest:true, frameVersion:0},
    sequenceNumber:34, destinationPANId:7, destination16:0,source16,commandId:4,
  }, Buffer.alloc(0));
  const stats = await attachSleepy(driver, () => {}, assert.fail);
  await add(9);
  await driver.onStreamRawFrame(request(5), {flags:16});
  assert.equal(frames.length, 0);
  await driver.onStreamRawFrame(request(4), {flags:16});
  assert.deepEqual(frames, [packet(9,false)]);
  assert.deepEqual([stats.polls,stats.delivered,stats.apsAcks], [1,1,0]);
  await driver.stop();
});

test('a missed MAC ACK on a command remains visible and never causes a duplicate send', async () => {
  const {driver, frames, add, poll, queue} = fakeChild([17]);
  const stats = await attachSleepy(driver, () => {}, assert.fail);
  await add(1);
  await poll(16);
  await poll(16,7,2);
  assert.equal(queue.length, 0);
  assert.deepEqual([frames.length, stats.delivered, stats.failed], [1,0,1]);
  await driver.stop();
});

test('recover an APS acknowledgment only on the next distinct marked poll, once at most', async () => {
  for (const errors of [[17],[17,17]]) {
    const expected = errors.length === 1 ? 1 : 0;
    const {driver, frames, poll, queue} = fakeChild(errors);
    const stats = await attachSleepy(driver, () => {}, assert.fail);
    await driver.apsHandler.sendACK();
    await poll(16);
    await poll(16);
    await poll(0,7,2);
    assert.equal(frames.length, 1);
    assert.equal(queue.length, 1);
    await poll(16,7,3);
    await poll(16,7,4);
    assert.equal(frames.length, 2);
    assert.deepEqual(frames[1],frames[0]);
    assert.equal(queue.length, 0);
    assert.deepEqual([stats.ackRetried,stats.ackRecovered], [1,expected]);
    await driver.stop();
  }
});

test('cancel acknowledgment recovery on rejoin, expiry, timeout or channel failure', async () => {
  for (const reason of ['rejoin','expiry','timeout','busy']) {
    const {driver, frames, poll, queue} = fakeChild([reason === 'busy' ? 18 : reason === 'timeout' ? 24 : 17]);
    const stats = await attachSleepy(driver, () => {}, assert.fail);
    await driver.apsHandler.sendACK();
    await poll(16);
    if (reason === 'rejoin') driver.nwkHandler.processRejoinReq();
    if (reason === 'expiry') queue[0].timestamp -= 8000;
    await poll(16,7,2);
    assert.equal(frames.length, 1,reason);
    assert.equal(stats.ackRetried, 0);
    await driver.stop();
  }
});

test('a new child disables the single-child optimization before any delivery', async () => {
  const {driver, add, poll, frames, modes} = fakeChild();
  let failures = 0;
  await attachSleepy(driver, () => {}, () => failures++);
  await add(1);
  driver.context.deviceTable.set(3n, {});
  await poll(16);
  await poll(16);
  assert.equal(failures, 1);
  assert.equal(frames.length, 0);
  await driver.stop();
  assert.equal(modes.at(-1), false);
});

test('an aging acknowledgment cannot turn into a new transaction', async t => {
  const {driver, queue, poll, frames} = fakeChild([17]);
  const stats = await attachSleepy(driver, () => {}, assert.fail);
  await driver.apsHandler.sendACK();
  await poll(16);
  assert.equal(queue.length, 1);
  const now = Date.now();
  t.mock.method(Date,'now',() => now + 1050);
  await poll(16,7,2);
  assert.equal(queue.length, 0);
  assert.equal(stats.expired, 1);
  assert.equal(frames.length, 1);
  await driver.stop();
});

test('expired messages stop being advertised and are never transmitted', async () => {
  const {driver, queue, modes, frames, add, poll} = fakeChild();
  const stats = await attachSleepy(driver, () => {}, assert.fail);
  await add(1);
  queue[0].timestamp -= 7800;
  await poll(16);
  assert.equal(stats.expired, 1);
  assert.equal(frames.length, 0);
  assert.equal(modes.at(-1), true);
  await driver.stop();
});

test('do not touch a pre-enabled source match setting or a second child', async () => {
  const {driver, modes} = fakeChild();
  driver.getProperty = async id => ({commandId:6,payload:writePropertyb(id,true)});
  await assert.rejects(attachSleepy(driver, assert.fail, assert.fail), /already active/);
  driver.context.deviceTable.set(10n, {});
  await assert.rejects(attachSleepy(driver, assert.fail, assert.fail), /one paired/);
  assert.equal(modes.length, 0);
});

test('hold overlapping sends and control operations until the matching status', async t => {
  const sent = [], failures = [];
  const q = transmitQueue(frame => sent.push(frame), e => failures.push(e), {gap: 1});
  t.after(q.close);
  const a = message(2, 3, 113), b = message(3, 3, 113), c = message(4, 2, 32);
  q.outgoing(Buffer.concat([a, b, c]));
  q.incoming(Buffer.concat([message(0, 6, 113), message(0, 6, 0, 0), message(1, 6, 0, 0), fixture(2, 0)]));
  assert.equal(q.stats.received, 1);
  assert.deepEqual(sent, [a]);
  const reply = message(2, 6, 0, 0);
  q.incoming(reply.subarray(0, 3));
  q.incoming(reply.subarray(3));
  await sleep(15);
  assert.deepEqual(sent, [a, b]);
  q.incoming(message(3, 6, 0, 17)); // transmission completed with an error
  await sleep(15);
  assert.deepEqual(sent, [a, b, c]);
  assert.deepEqual([q.stats.sent, q.stats.completed, q.stats.held], [2, 2, 2]);
  assert.ok(q.stats.maxWaitMs >= 0);
  assert.deepEqual(q.stats.errorCodes, {17: 1});
  assert.equal(q.stats.noAck, 1);
  assert.deepEqual(failures, []);
});

test('distinguish multibyte statuses with the same leading byte', t => {
  for (const [tail, status] of [[1, 139], [2, 267]]) {
    const q = transmitQueue(() => {}, assert.fail);
    t.after(q.close);
    q.outgoing(message(1, 3, 113));
    q.incoming(message(1, 6, 0, 0x8b, tail, 0, 0));
    assert.deepEqual(q.stats.errorCodes, {[status]: 1});
    assert.equal(q.stats.otherErrors, 1);
    assert.equal(q.stats.completed, 1);
  }
});

test('a stack abort remains a failed send and is never retried', async t => {
  const sent = [];
  const q = transmitQueue(frame => sent.push(frame), assert.fail);
  t.after(q.close);
  q.outgoing(message(1, 3, 113));
  q.incoming(message(1, 6, 0, 0x8b, 0x80, 0x01));
  await sleep(15);
  assert.equal(sent.length, 1);
  assert.deepEqual(q.stats.errorCodes, {16395:1});
  assert.equal(q.stats.aborted, 1);
  assert.equal(q.stats.otherErrors, 1);
  assert.equal(q.stats.noAck, 0);
});

test('truncated status cannot release a waiting transmit', t => {
  const sent = [], failures = [];
  const q = transmitQueue(frame => sent.push(frame), error => failures.push(error));
  t.after(q.close);
  q.outgoing(Buffer.concat([message(1, 3, 113), message(2, 3, 113)]));
  q.incoming(message(1, 6, 0, 0x8b));
  assert.match(failures[0].message, /Truncated radio transmit status/);
  assert.equal(q.stats.completed, 0);
  assert.equal(sent.length, 1);
});

test('a late completion within the OpenThread window releases one waiting send', async t => {
  const sent = [], failures = [];
  const q = transmitQueue(frame => sent.push(frame), e => failures.push(e));
  t.after(q.close);
  q.outgoing(Buffer.concat([message(1, 3, 113), message(2, 3, 113)]));
  await sleep(1600);
  assert.equal(sent.length, 1);
  q.incoming(message(1, 6, 0, 0));
  await sleep(30);
  assert.equal(sent.length, 2);
  q.incoming(message(2, 6, 0, 0));
  assert.equal(q.stats.completed, 2);
  assert.ok(q.stats.maxWaitMs >= 1500);
  assert.deepEqual(failures, []);
});

test('missing completion stops the queue without sending, retrying or accepting a late reply', async t => {
  const sent = [], failures = [];
  const q = transmitQueue(frame => sent.push(frame), e => failures.push(e), {timeout: 10});
  t.after(q.close);
  q.outgoing(Buffer.concat([message(1, 3, 113), message(2, 3, 113)]));
  await sleep(25);
  q.incoming(message(1, 6, 0, 0));
  q.outgoing(message(3, 2, 32));
  assert.equal(sent.length, 1);
  assert.equal(failures.length, 1);
  assert.match(failures[0].message, /timed out/);
});

test('after transmit timeout only the current driver can disable its interface and stream', async t => {
  const sent = [], failures = [];
  const q = transmitQueue(frame => sent.push(frame), e => failures.push(e), {timeout: 10});
  t.after(q.close);
  const enable = message(1, 3, 32, 1);
  const send = message(2, 3, 113);
  q.outgoing(Buffer.concat([enable, send, message(3, 3, 113)]));
  await sleep(25);
  assert.equal(failures.length, 1);
  const disable = message(5, 3, 32, 0);
  const streamOff = message(6, 3, 55, 0);
  q.outgoing(Buffer.concat([enable, send, message(4, 1, 2), message(5, 3, 32, 0, 1), disable, streamOff]));
  assert.deepEqual(sent, [enable, send, disable, streamOff]);
  q.close();
  q.outgoing(disable);
  assert.equal(sent.length, 4);
});

test('a stopped queue rejects radio writes without ownership', () => {
  for (const owned of [false, true]) {
    const sent = [];
    const q = transmitQueue(frame => sent.push(frame), assert.fail, {
      checkOwner() { if (owned) throw Error('service changed'); },
    });
    if (owned) q.outgoing(message(1, 3, 32, 1));
    q.halt();
    q.outgoing(message(2, 3, 32, 0));
    q.outgoing(message(3, 3, 55, 0));
    q.close();
    assert.equal(sent.length, Number(owned));
  }
});

test('duplicate ID and queue overflow stop pending writes', () => {
  for (const ids of [[1, 1], [1,2,3,4,5,6,7,8,9,10]]) {
    const sent = [], failures = [];
    const q = transmitQueue(frame => sent.push(frame), e => failures.push(e));
    q.outgoing(Buffer.concat(ids.map(id => message(id, 3, 113))));
    q.close();
    assert.equal(sent.length, 1);
    assert.match(failures[0].message, /backlog/);
  }
});

test('incomplete state does not cause regeneration of coordinator identity', t => {
  const dir = mkdtempSync(join(tmpdir(), 'maczigbee-test-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  writeFileSync(join(dir, 'database.db'), '');
  assert.throws(() => ensureNetwork(dir), /Incomplete/);
  assert.throws(() => statSync(join(dir, 'zoh_config.json')), {code: 'ENOENT'});
});

test('private network state survives restart and foreign state is refused', t => {
  const dir = mkdtempSync(join(tmpdir(), 'maczigbee-test-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  ensureNetwork(dir);
  const file = join(dir, 'configuration.yaml');
  const saved = readFileSync(file, 'utf8');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const cfg = JSON.parse(saved);
  assert.equal(cfg.advanced.network_key, 'GENERATE');
  assert.equal(cfg.frontend.host, '127.0.0.1');
  assert.equal(cfg.serial.adapter, 'zoh');
  assert.ok(!cfg.permit_join);
  const network = readFileSync(join(dir, 'zoh_config.json'), 'utf8');
  ensureNetwork(dir);
  assert.equal(readFileSync(file, 'utf8'), saved);
  assert.equal(readFileSync(join(dir, 'zoh_config.json'), 'utf8'), network);
  writeFileSync(file, 'version: 5\nserial:\n  adapter: ember\n');
  assert.throws(() => ensureNetwork(dir), /separate directory/);
  assert.match(readFileSync(file, 'utf8'), /ember/);
});

test('local-only configuration and input bounds', () => {
  for (const value of ['-1', 0, 65536, '12.1', 'localhost', '8888/other'])
    assert.throws(() => port(value));
  const env = environment('/tmp/example', 10000, 10100, 8878);
  assert.equal(env.MACZIGBEE_DIRECT_ONLY, '0');
  assert.equal(env.ZIGBEE2MQTT_CONFIG_ADVANCED_CACHE_STATE, undefined);
  const direct = environment('/tmp/example', 10000, 10100, null, true);
  assert.equal(direct.MACZIGBEE_DIRECT_ONLY, '1');
  assert.equal(direct.ZIGBEE2MQTT_CONFIG_ADVANCED_CACHE_STATE, undefined);
  assert.equal(env.ZIGBEE2MQTT_CONFIG_ADVANCED_ADAPTER_CONCURRENT, '1');
  assert.equal(env.ZIGBEE2MQTT_CONFIG_SERIAL_PORT, 'tcp://127.0.0.1:10000');
  assert.equal(env.ZIGBEE2MQTT_CONFIG_MQTT_SERVER, 'mqtt://127.0.0.1:10100');
  assert.equal(env.ZIGBEE2MQTT_CONFIG_FRONTEND_HOST, '127.0.0.1');
  assert.equal(environment('/tmp/example', 1, 2, null).ZIGBEE2MQTT_CONFIG_FRONTEND_ENABLED,'false');
});

test('bounded runs start timing once online and reject invalid durations', async t => {
  for (const n of ['', '0', '1.1', '-1', '2147484', '12s']) assert.throws(() => durationMs(n));
  assert.equal(durationMs('3600'), 3600000);
  assert.equal(durationMs(undefined), null);
  let stops = 0;
  const limit = onlineDeadline(35, () => { stops++; limit.cancel(); });
  t.after(limit.cancel);
  await sleep(50);
  assert.equal(stops, 0);
  limit.start();
  await sleep(20);
  limit.start();
  await sleep(25);
  assert.equal(stops, 1);
  limit.check();
  assert.equal(stops, 1);
  limit.start();
  limit.cancel();
  await sleep(45);
  assert.equal(stops, 1);
});

test('first pair accepts an empty directory and refuses existing or partial state', t => {
  const dir = mkdtempSync(join(tmpdir(), 'maczigbee-test-'));
  t.after(() => rmSync(dir, {recursive:true,force:true}));
  checkFirstPair(join(dir, 'absent'));
  checkFirstPair(dir);
  const release = lockNetwork(dir);
  assert.throws(() => lockNetwork(dir), /already locked/);
  ensureNetwork(dir);
  checkFirstPair(dir);
  release();
  lockNetwork(dir)();
  writeFileSync(join(dir, 'database.db'), 'partial');
  assert.throws(() => checkFirstPair(dir), /empty network/);
  const run = spawnSync(process.execPath, ['bin/maczigbee.js', 'pair', '--data-dir', dir], {encoding:'utf8'});
  assert.equal(run.status, 1);
  assert.match(run.stderr, /empty network/);
  assert.equal(run.stdout, '');
});

function pairingFixture(t) {
  const broker = new EventEmitter(), requests = [], failures = [], messages = [];
  broker.publish = (packet, done) => {
    assert.equal(packet.retain, false);
    assert.equal(packet.topic, 'zigbee2mqtt/bridge/request/permit_join');
    requests.push(JSON.parse(packet.payload.toString()));
    done(null);
  };
  const send = (topic, data, retain = false) => broker.emit('publish', {
    topic:'zigbee2mqtt/bridge/' + topic, payload:Buffer.from(JSON.stringify(data)), retain,
  });
  const answer = (request, status = 'ok') => send('response/permit_join',
    {transaction:request.transaction, data:{time:request.time}, status});
  const join = (id, status, retain) => send('event', {type:status ? 'device_interview' : 'device_joined',
    data:{ieee_address:id, status, friendly_name:'private-name', supported:true}}, retain);
  const trial = firstPair(broker, e => failures.push(e), msg => messages.push(msg));
  t.after(trial.stop);
  return {requests, failures, messages, trial, answer, join, id:'0x' + '01'.repeat(8)};
}

test('pair waits for its own confirmations, closes on the first live join and tracks interview separately', t => {
  const {requests, failures, messages, trial, answer, join, id} = pairingFixture(t);
  assert.equal(requests[0].time,120);
  answer({...requests[0], transaction:'old'});
  assert.equal(messages.length,0);
  answer(requests[0]);
  join(id, undefined, true);
  assert.equal(requests.length,1);
  join(id);
  join(id, 'started');
  assert.deepEqual(requests.map(r => r.time),[120,0]);
  join(id, 'successful');
  assert.equal(trial.complete,false);
  answer(requests[1]);
  assert.equal(trial.complete,true);
  assert.ok(!messages.join(' ').includes(id) && !messages.join(' ').includes('private-name'));
  assert.deepEqual(failures,[]);
});

test('pair handles a fast join before the open response and refuses a failed close', t => {
  const {requests, failures, trial, answer, join, id} = pairingFixture(t);
  join(id);
  answer(requests[0]);
  assert.equal(requests[1].time,0);
  answer(requests[1], 'error');
  assert.equal(failures.length,1);
  assert.equal(trial.complete,false);
});

test('pair closes an empty window, exits with a failure and never reopens it', t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const {requests, failures, trial, answer} = pairingFixture(t);
  answer(requests[0]);
  t.mock.timers.tick(119999);
  assert.equal(requests.length,1);
  t.mock.timers.tick(1);
  assert.deepEqual(requests.map(r => r.time),[120,0]);
  answer(requests[1]);
  t.mock.timers.tick(120000);
  assert.equal(requests.length,2);
  assert.equal(trial.complete,false);
  assert.match(failures[0].message,/No device joined/);
});

test('a silent broker or an interrupted window cannot claim successful pairing', t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const timed = pairingFixture(t);
  t.mock.timers.tick(12000);
  assert.match(timed.failures[0].message,/unconfirmed/);
  assert.equal(timed.trial.complete,false);
  const cancelled = pairingFixture(t);
  cancelled.answer(cancelled.requests[0]);
  cancelled.trial.stop();
  cancelled.join(cancelled.id,'successful');
  t.mock.timers.tick(130000);
  assert.equal(cancelled.requests.length,1);
  assert.equal(cancelled.trial.complete,false);
});

test('pair fails on a second device or a failed interview', t => {
  for (const second of [false,true]) {
    const {requests, failures, answer, join, id} = pairingFixture(t);
    answer(requests[0]);
    join(id);
    if (second) join('0x'+'ab'.repeat(8));
    else join(id, 'failed');
    assert.equal(failures.length,1);
  }
});

test('doctor emits a structured report even on an incompatible platform', () => {
  const run = spawnSync(process.execPath, ['bin/maczigbee.js','doctor','--json'], {encoding:'utf8'});
  const report = JSON.parse(run.stdout);
  assert.equal(report.platform, process.platform);
  assert.equal(report.radioOpened, false);
  assert.equal(report.bluetoothRisk, true);
  assert.equal(run.status, report.error ? 1 : 0);
});

test('pair and start reach the platform check without extra flags', t => {
  const dir = mkdtempSync(join(tmpdir(), 'maczigbee-test-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  // Force an unsupported CPU in the child so even a supported Mac stops before compilation.
  const unsupported = 'data:text/javascript,Object.defineProperty(process,"arch",{value:"test"})';
  for (const opts of [['pair'], ['start'], ['start', '--mqtt-port', '1883', '--headless']]) {
    const run = spawnSync(process.execPath, ['--import', unsupported, 'bin/maczigbee.js', ...opts, '--data-dir', dir],
      {encoding: 'utf8', timeout: 3000});
    assert.equal(run.status, 1);
    assert.match(run.stderr, /Requires macOS and an arm64 build/);
    assert.equal(run.stdout, '');
    assert.throws(() => statSync(join(dir, 'configuration.yaml')), {code: 'ENOENT'});
  }
});

test('direct mode rejects a router in the saved table before radio startup', t => {
  const dir = mkdtempSync(join(tmpdir(), 'maczigbee-test-'));
  t.after(() => rmSync(dir, {recursive:true,force:true}));
  ensureNetwork(dir);
  function save(capabilities) {
    const data = Buffer.alloc(256);
    // Required network parameters (tags 1–11), all synthetic.
    const widths = [8,2,8,1,1,1,16,4,1,16,4];
    let offset = 0;
    for (const [index, width] of widths.entries()) offset = writeTLV(data, offset, index + 1, Buffer.alloc(width));
    const end = writeTLV(data, offset, 128, serializeDeviceEntry(9n, 4, capabilities, true, true));
    writeFileSync(join(dir, 'zoh.save'), data.subarray(0,end), {mode:0o600});
  }
  save(0x82);
  assert.throws(() => checkSleepyNetwork(dir, true), /paired sleeping sensor/);
  save(0x80);
  checkSleepyNetwork(dir, true);
});

test('a timed sleepy child test never creates a network or claims a radio for missing state', t => {
  const dir = mkdtempSync(join(tmpdir(), 'maczigbee-test-'));
  t.after(() => rmSync(dir, {recursive:true,force:true}));
  for (const flag of ['--sleepy-child','--direct-only']) for (const options of [[],['--duration','40']]) {
    const args = ['bin/maczigbee.js','start',flag,'--data-dir',dir,...options];
    const run = spawnSync(process.execPath, args, {encoding:'utf8'});
    assert.equal(run.status, 1);
    assert.match(run.stderr, options.length ? /private saved network/ : /--duration/);
    assert.equal(run.stdout,'');
    assert.throws(() => statSync(join(dir,'configuration.yaml')), {code:'ENOENT'});
  }
});

test('reject invalid CLI combinations before radio access', () => {
  for (const args of [['pair','--direct-only'],['pair','--mqtt-port','1883'],['pair','--duration','60'],
    ['start','--port','0'],['start','--headless'],['start','--mqtt-port','8878'],['--bogus']]) {
    const run = spawnSync(process.execPath, ['bin/maczigbee.js', ...args], {encoding:'utf8'});
    assert.equal(run.status, 1);
    assert.doesNotMatch(run.stderr, /Using the shared radio/);
    assert.doesNotMatch(run.stdout, /TSI/);
  }
});

test('native helper compiles and exits without a parent connection', {skip:process.platform !== 'darwin'}, t => {
  const build = compile();
  t.after(build.remove);
  const run = spawnSync(build.exe, [], {encoding: 'utf8'});
  assert.equal(run.status, 1);
  assert.match(run.stderr, /maczigbee/);
});

test('the embedded MQTT broker binds to loopback and closes idle sockets', {timeout: 4000}, async t => {
  const broker = await localBroker(assert.fail);
  t.after(() => broker.close());
  assert.equal(broker.address, '127.0.0.1');
  const socket = connect(broker.port, broker.address);
  t.after(() => socket.destroy());
  await once(socket, 'connect');
  const closed = once(socket, 'close');
  await broker.close();
  await closed;
});

test('only the intended child owns a local connection', {skip:process.platform !== 'darwin'}, async t => {
  const server = createServer();
  t.after(() => server.close());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const child = spawn(process.execPath, ['-e', 'require("net").connect(+process.argv[1],"127.0.0.1")',String(server.address().port)]);
  t.after(() => child.kill());
  const [socket] = await once(server, 'connection');
  t.after(() => socket.destroy());
  assert.equal(isChildSocket(process.pid, socket), false);
  assert.equal(isChildSocket(child.pid, socket), true);
});

// A simulated radio as a real helper process. It answers what the driver asks
// and rejects one property. The physical radio is never opened.
function simulated(t, {reject = 0, stuck = false, foreign = false} = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'maczigbee-sim-')));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const helper = join(root, 'helper.mjs'), state = join(root, 'radio.json');
  writeFileSync(helper, `#!${process.execPath}
import {Socket} from 'node:net';
import {writeFileSync} from 'node:fs';
import {encodeSpinelFrame, decodeSpinelFrame, getPackedUInt} from ${JSON.stringify(import.meta.resolve('zigbee-on-host/dist/spinel/spinel.js'))};
import {frameReader} from ${JSON.stringify(new URL('../lib/radio.js', import.meta.url).href)};
const frame = (tid, commandId, body) => { const e = encodeSpinelFrame({header: {flg: 2, nli: 0, tid}, commandId, payload: Buffer.from(body)}); return Buffer.from(e.data.subarray(0, e.length)); };
const values = new Map([[1, [4, 3]], [2, [...Buffer.from('SIMULATED/1.0\\0')]], [3, [3]], [176, [11]], [177, [4]],
  [36, [0xb5]], [37, [0]], [38, [0xa0]], [39, [0x9c]], [32, [0]], [55, [0]], [4867, [0]]]);
let raw = Buffer.alloc(0), reads = 0;
const pipe = new Socket({fd: 3});
pipe.on('error', () => process.exit(0));
pipe.on('end', () => process.exit(0));
pipe.on('data', chunk => {
  raw = Buffer.concat([raw, chunk]);
  while (raw.length > 2 && raw.length >= 2 + raw.readUInt16BE(0)) {
    const size = raw.readUInt16BE(0);
    parse(raw.subarray(2, 2 + size));
    raw = raw.subarray(2 + size);
  }
});
const parse = frameReader((_, decoded) => {
  const {header: {tid}, commandId, payload} = decodeSpinelFrame(decoded);
  if (commandId === 1) return pipe.write(frame(0, 6, [0, 114]));
  const [id, offset] = getPackedUInt(payload, 0);
  // Something else switches the radio on after the first idle check.
  if (commandId === 2 && id === 32 && ${foreign} && reads++) return pipe.write(frame(tid, 6, [32, 1]));
  if (commandId === 2) return pipe.write(values.has(id) ? frame(tid, 6, [...payload.subarray(0, offset), ...values.get(id)]) : frame(tid, 6, [0, 13]));
  if (id === ${reject}) return pipe.write(frame(tid, 6, [0, 3]));
  if (!(id === 32 && ${stuck} && !payload[offset])) values.set(id, [...payload.subarray(offset)]);
  writeFileSync(${JSON.stringify(state)}, JSON.stringify({phy: values.get(32)[0], stream: values.get(55)[0]}));
  pipe.write(frame(tid, 6, payload));
});
`);
  chmodSync(helper, 0o755);
  const code = process.exitCode, errors = [];
  t.after(() => { process.exitCode = code; });
  t.mock.method(console, 'error', (...args) => errors.push(args.join(' ')));
  return {dir: join(root, 'data'), helper, errors, radio: () => existsSync(state) ? JSON.parse(readFileSync(state)) : null};
}
const sim = {skip: process.platform !== 'darwin', timeout: 60000};
const stillOn = 'Radio shutdown unconfirmed. The radio is still on from this session. Restart the Mac before trying again.';

// PHY_CHAN and MAC_RAW_STREAM_ENABLED. Both are set after the radio is switched on.
for (const [reject, stuck] of [[33, false], [55, false], [33, true]]) {
  test('Zigbee2MQTT fails on property ' + reject + (stuck ? ' and the radio ignores the off command' : ' and the radio is switched off'), sim, async t => {
    const w = simulated(t, {reject, stuck}), mask = process.umask(0o077);
    t.after(() => process.umask(mask));
    await assert.rejects(session({dir: w.dir, exe: w.helper, webPort: null, duration: 4000}),
      {message: 'Zigbee2MQTT could not start the coordinator. The radio rejected a startup command (INVALID_ARGUMENT).'});
    assert.deepEqual(w.radio(), {phy: stuck ? 1 : 0, stream: 0});
    assert.deepEqual(w.errors, stuck ? [stillOn] : []);
  });
}

test('the radio is not switched off once ownership is lost', sim, async t => {
  const w = simulated(t), peer = new PassThrough();
  let lost = false;
  const radio = await openRadio(w.helper, assert.fail, () => { if (lost) throw Error('Bluetooth restarted.'); });
  radio.connect(peer);
  peer.emit('data', message(1, 3, 32, 1));
  while (!w.radio()) await sleep(10);
  lost = true;
  await radio.close();
  assert.equal(w.radio().phy, 1);
  assert.match(w.errors[0], /unconfirmed.*Bluetooth restarted/);
});

test('a radio this session never switched on is only read', sim, async t => {
  const w = simulated(t, {foreign: true});
  const radio = await openRadio(w.helper, assert.fail, () => {});
  radio.connect(new PassThrough());
  await radio.close();
  assert.equal(w.radio(), null); // Written on every property change.
  assert.equal(w.errors.length, 1);
});

test('startup reasons never repeat upstream text', () => {
  assert.match(startupReason('Error: -x-> SPINEL[tid=4] Timeout after 10000ms'), /did not answer/);
  assert.match(startupReason('Error: Reset timeout after 5000ms'), /reset/);
  assert.match(startupReason('Error: Failed with status=undefined'), /unknown status/);
  assert.equal(startupReason('Error: Failed with status=BUSY private'), 'The radio rejected a startup command (BUSY).');
  assert.equal(startupReason('Error: device private key private'), null);
});
