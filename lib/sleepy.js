// SPDX-License-Identifier: MIT
import {AsyncLocalStorage} from 'node:async_hooks';
import {decodeMACFrameControl, decodeMACHeader, decodeMACPayload, encodeMACFrameZigbee} from 'zigbee-on-host/dist/zigbee/mac.js';
import {getPackedUInt, writePropertyb} from 'zigbee-on-host/dist/spinel/spinel.js';

export const MATCH = 4867; // SPINEL_PROP_MAC_SRC_MATCH_ENABLED
const ACKED_FP = 0x10;
const lifetime = 7680; // Zigbee on Host MAC_INDIRECT_TRANSMISSION_TIMEOUT, ms

// The upstream encoder sets this flag at enqueue time. A child needs to
// know whether there is another message when this one actually leaves.
export function pendingBit(frame, more) {
  const [fc, start] = decodeMACFrameControl(frame, 0);
  if (fc.framePending === more || fc.frameType !== 1 || fc.frameVersion !== 0 ||
      fc.securityEnabled || !fc.panIdCompression || fc.destAddrMode !== 2 || fc.sourceAddrMode !== 2)
    return frame;
  const [header, end] = decodeMACHeader(frame, start, fc);
  const payload = decodeMACPayload(frame, end, fc, header);
  header.frameControl.framePending = more;
  // The decoder expands the shared PAN ID. The encoder expects it omitted.
  header.sourcePANId = undefined;
  return encodeMACFrameZigbee(header, payload);
}

function matchValue(response) {
  const [id, offset] = getPackedUInt(response.payload, 0);
  if (response.commandId !== 6 || id !== MATCH || response.payload.length !== offset + 1 ||
      response.payload[offset] > 1) throw Error('Unexpected source match response.');
  return Boolean(response.payload[offset]);
}

// The pinned stack calls these two methods at startup and on its routing
// timers. Leave the MAC, replies, directed route requests and errors alone.
// This is intentionally an opt-in, non-mesh experiment.
export function installDirectOnly(driver, fault) {
  const {context, nwkHandler: nwk} = driver;
  const [id] = context.deviceTable.keys();
  const child = context.deviceTable.get(id);
  const eligible = () => context.deviceTable.size === 1 && context.deviceTable.get(id) === child &&
    child?.authorized && child.neighbor && child.capabilities?.deviceType === 0 &&
    child.capabilities.rxOnWhenIdle === false && context.trustCenterPolicies.allowJoins === false &&
    !context.pendingAssociations.size;
  if (!eligible() || typeof nwk.sendLinkStatus !== 'function' || typeof nwk.sendRouteReq !== 'function')
    throw Error('Direct mode requires a closed network with a single sleepy end device.');
  const route = nwk.sendRouteReq.bind(nwk);
  let stopped = false;
  function check() {
    if (stopped || eligible()) return;
    stopped = true;
    fault();
  }
  nwk.sendLinkStatus = async () => { check(); };
  nwk.sendRouteReq = async (...args) => {
    if (args[0] === 1 && args[1] === 0xfffc && args[2] === undefined) return check();
    return route(...args);
  };
  const guard = setInterval(check, 2000);
  guard.unref();
  const stop = driver.stop.bind(driver);
  driver.stop = async () => {
    clearInterval(guard);
    stopped = true;
    await stop();
  };
}

// Count complete, on-air ZCL Report Attributes records for the SNZB-02M.
// A read response or a cached value on another cluster is not a report.
const climate = new Map([
  [0x0402, ['temperature', 0, 0x29, 2]],
  [0x0405, ['humidity', 0, 0x21, 2]],
  [0x0403, ['pressure', 4, 0x2b, 4]],
]);
function reportField(data, cluster) {
  const field = climate.get(cluster);
  if (!field || (data[0] & 3) !== 0) return;
  const [name, attr, type, size] = field;
  const offset = data[0] & 4 ? 5 : 3;
  if (data.length >= offset + 3 + size && data[offset - 1] === 0x0a &&
      data.readUInt16LE(offset) === attr && data[offset + 2] === type) return name;
}

// Single direct child only. With source matching off the radio advertises
// pending data on every poll. With matching on and an empty table, none.
// Never replace address tables or change the MAC's automatic ACK policy.
export async function attachSleepy(driver, publish, fault, observe = 0) {
  const {context, macHandler: mac, nwkHandler: nwk, apsHandler: aps} = driver;
  const [id] = context.deviceTable.keys();
  const device = context.deviceTable.get(id);
  const queue = context.indirectTransmissions.get(id);
  const eligible = () => context.deviceTable.size === 1 && context.deviceTable.get(id) === device &&
    device?.authorized && device.neighbor && device.capabilities?.rxOnWhenIdle === false &&
    context.indirectTransmissions.get(id) === queue && Array.isArray(queue);
  if (!eligible()) throw Error('Expected one paired sleepy child.');
  const stats = {polls:0, empty:0, emptyPending:0, pending:0, held:0, expired:0, delivered:0,
    failed:0, corrected:0, rejoins:0, announces:0, apsAcks:0, enabled:0, switches:0, restored:0,
    baselineEmpty:0, baselinePending:0, noMetadata:0, busyPolls:0,
    ackMisses:0, ackRetried:0, ackRecovered:0,
    temperatureReports:0, humidityReports:0, pressureReports:0,
    temperatureLast:0, humidityLast:0, pressureLast:0};
  const flags = new AsyncLocalStorage();
  const delivery = new AsyncLocalStorage();
  const raw = driver.onStreamRawFrame.bind(driver);
  driver.onStreamRawFrame = (frame, metadata) => flags.run(metadata?.flags, raw, frame, metadata);
  const rejoin = nwk.processRejoinReq.bind(nwk);
  nwk.processRejoinReq = (...args) => {
    stats.rejoins++;
    return rejoin(...args);
  };
  const handleAPS = aps.processFrame.bind(aps);
  aps.processFrame = (data, header, network, packet, ...rest) => {
    if (packet.frameControl.frameType === 2) stats.apsAcks++;
    if (packet.frameControl.frameType === 0 && packet.profileId === 0 && packet.clusterId === 19)
      stats.announces++;
    if (packet.frameControl.frameType === 0 && packet.profileId === 260 && network.source16 === device.address16) {
      const field = reportField(data, packet.clusterId);
      if (field) {
        stats[field + 'Reports']++;
        stats[field + 'Last'] = Date.now();
        publish({...stats});
      }
    }
    return handleAPS(data, header, network, packet, ...rest);
  };
  // Read the original mode after the driver's stack reset. Refuse to
  // overwrite pre-existing source matching state.
  const initial = matchValue(await driver.getProperty(MATCH, 3000));
  if (initial) throw Error('Source matching already active.');
  let active = false, stopping = false, failed = false, writing, expiry, serving = false, retry;
  // Tag only the stack's own APS acknowledgment replies. Never retain
  // application commands, rejoin responses or arbitrary radio traffic.
  const ackScope = new AsyncLocalStorage();
  const acknowledgments = new WeakSet();
  const sendACK = aps.sendACK.bind(aps);
  aps.sendACK = (...args) => ackScope.run(true, sendACK, ...args);
  function expires(slot) {
    const deadline = slot.timestamp + lifetime;
    return retry?.slot === slot ? Math.min(deadline, retry.until) : deadline;
  }
  function prune() {
    if (retry && (retry.slot !== queue[0] || retry.rejoins !== stats.rejoins ||
        retry.address !== device.address16 || retry.until <= Date.now())) {
      if (retry.slot === queue[0]) { queue.shift(); stats.expired++; }
      retry = undefined;
    }
    while (queue.length && expires(queue[0]) <= Date.now()) {
      if (retry?.slot === queue[0]) retry = undefined;
      queue.shift();
      stats.expired++;
    }
  }
  async function change(value) {
    await driver.setProperty(writePropertyb(MATCH, value), 5000);
    active = value;
    stats.enabled = Number(value);
    stats.switches++;
  }
  // Coalesce queue changes during a Spinel operation. Never race opposite
  // settings or ask the controller to perform a second transmit.
  function sync() {
    if (stopping || failed || writing) return;
    if (!eligible()) {
      failed = true;
      fault();
      return;
    }
    clearTimeout(expiry);
    prune();
    if (queue.length) {
      expiry = setTimeout(sync, Math.max(1, expires(queue[0]) - Date.now()));
      expiry.unref();
    }
    const desired = stats.baselineEmpty >= observe && !queue.length && !context.pendingAssociations.size;
    if (desired === active) return;
    writing = change(desired).then(() => {
      writing = undefined;
      sync();
    }, () => {
      failed = true;
      fault();
    });
  }
  const enqueue = mac.sendFrame.bind(mac);
  mac.sendFrame = async (...args) => {
    // In the pinned stack sendFrame pushes the indirect entry synchronously.
    const count = queue.length;
    const pending = enqueue(...args);
    if (ackScope.getStore() && queue.length === count + 1) acknowledgments.add(queue[count]);
    const result = await pending;
    sync();
    return result;
  };
  const send = mac.sendFrameDirect.bind(mac);
  mac.sendFrameDirect = async (sequence, frame, dest, extended) => {
    const attempt = delivery.getStore();
    if (!attempt || extended !== id) return send(sequence, frame, dest, extended);
    prune();
    const updated = pendingBit(frame, queue.length > 0);
    if (updated !== frame) stats.corrected++;
    const before = context.macNoACKs.get(dest) ?? 0;
    const ok = await send(sequence, updated, dest, extended);
    if (ok) stats.delivered++;
    else stats.failed++;
    // MACHandler increments this counter only on an explicit NO_ACK.
    // A timeout or busy channel is never authorization to send again.
    attempt.ok = ok;
    attempt.missed = !ok && dest === device.address16 && context.macNoACKs.get(dest) === before + 1;
    return ok;
  };
  const poll = mac.processDataReq.bind(mac);
  mac.processDataReq = async (data, offset, header) => {
    if (stopping || failed) return offset;
    if (!eligible()) {
      failed = true;
      fault();
      return offset;
    }
    const source = header.source64 ?? context.address16ToAddress64.get(header.source16);
    if (source !== id) return poll(data, offset, header);
    if (header.destinationPANId !== context.netParams.panId ||
        (header.destination16 !== 0 && header.destination64 !== context.netParams.eui64)) return offset;
    if (context.pendingAssociations.has(id)) return poll(data, offset, header);
    prune();
    stats.polls++;
    if (flags.getStore() === undefined) stats.noMetadata++;
    const fp = Boolean(flags.getStore() & ACKED_FP);
    if (fp) stats.pending++;
    if (!queue.length) {
      stats.empty++;
      if (fp) stats.emptyPending++;
      if (stats.baselineEmpty < observe) {
        stats.baselineEmpty++;
        if (fp) stats.baselinePending++;
      }
      sync();
      return offset;
    }
    stats.busyPolls++;
    // If the controller has demonstrated FP reporting, an unmarked
    // poll means the child may already be asleep. Preserve FIFO order.
    if (serving || (stats.pending && flags.getStore() !== undefined && !fp) ||
        (retry && (!fp || !Number.isInteger(header.sequenceNumber) || retry.sequence === header.sequenceNumber))) {
      stats.held++;
      sync();
      return offset;
    }
    const slot = queue[0], again = retry?.slot === slot;
    const attempt = {}, rejoins = stats.rejoins, address = device.address16;
    serving = true;
    retry = undefined;
    try {
      const result = await delivery.run(attempt, poll, data, offset, header);
      if (again) {
        stats.ackRetried++;
        if (attempt.ok) stats.ackRecovered++;
      }
      if (attempt.missed && acknowledgments.has(slot)) {
        stats.ackMisses++;
        // Keep the original entry and expiry. Allow one fresh, positively
        // marked poll within a second. Never initiate an immediate send.
        if (!again && !stopping && !failed && eligible() && fp && Number.isInteger(header.sequenceNumber) &&
            rejoins === stats.rejoins && address === device.address16 && !queue.includes(slot)) {
          retry = {slot, sequence: header.sequenceNumber, until: Date.now() + 1000, rejoins, address};
          queue.unshift(slot);
        }
      }
      return result;
    } finally {
      serving = false;
      sync();
    }
  };
  const timer = setInterval(() => publish({...stats}), 30000);
  timer.unref();
  const stop = driver.stop.bind(driver);
  driver.stop = async () => {
    stopping = true;
    clearTimeout(expiry);
    clearInterval(timer);
    try {
      await writing;
      if (active || failed) await change(false);
      stats.restored = Number(!matchValue(await driver.getProperty(MATCH, 2500)));
    } catch { stats.restored = 0; }
    finally {
      try { publish({...stats}); } finally { await stop(); }
    }
  };
  sync();
  await writing;
  publish({...stats});
  return stats;
}
