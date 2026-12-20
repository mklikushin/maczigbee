// SPDX-License-Identifier: MIT
import {randomUUID} from 'node:crypto';

const bridge = 'zigbee2mqtt/bridge/';
const seconds = 120;

// Use only our ephemeral broker. Events may contain private identifiers,
// friendly names or arbitrary text, so render only fixed status messages.
export function firstPair(broker, fail, log = console.log) {
  let active = true, opened = false, closing = false, closed = false;
  let device, interviewed = false, responseTimer, windowTimer, transaction;
  function progress() {
    if (closed && interviewed) log('Joining closed and interview complete. Check Exposes for live values before leaving.');
  }
  function stop() {
    active = false;
    clearTimeout(responseTimer);
    clearTimeout(windowTimer);
    broker.off('publish', receive);
  }
  function failed(message) {
    if (!active) return;
    stop();
    fail(Error(message));
  }
  function request(time) {
    transaction = randomUUID();
    responseTimer = setTimeout(() => failed('Pairing window status unconfirmed. Stopping.'), 12000);
    const payload = Buffer.from(JSON.stringify({time, device:'coordinator', transaction}));
    broker.publish({topic:bridge + 'request/permit_join', payload, qos:0, retain:false}, error => {
      if (error) failed('Could not reach the local pairing service.');
    });
  }
  function close() {
    if (!opened || closing || !active) return;
    closing = true;
    clearTimeout(windowTimer);
    request(0);
  }
  function receive(packet) {
    if (!active || packet.retain || packet.payload?.length > 65536 ||
        (packet.topic !== bridge + 'response/permit_join' && packet.topic !== bridge + 'event')) return;
    let event;
    try { event = JSON.parse(packet.payload.toString()); } catch { return; }
    if (packet.topic === bridge + 'response/permit_join') {
      if (!transaction || event?.transaction !== transaction) return;
      transaction = undefined;
      clearTimeout(responseTimer);
      if (event.status !== 'ok' || event.data?.time !== (closing ? 0 : seconds))
        return failed('The coordinator did not confirm the pairing window. Stopping.');
      if (closing) {
        closed = true;
        log('Joining closed.');
        progress();
        if (!device) failed('No device joined within two minutes. Check its pairing mode and run pair again.');
      } else {
        opened = true;
        if (device) return close();
        log('Joining open for up to 120 seconds. Put one device in pairing mode now.');
        windowTimer = setTimeout(close, seconds * 1000);
      }
      return;
    }
    if (!['device_joined','device_interview'].includes(event?.type)) return;
    const id = event.data?.ieee_address;
    if (typeof id !== 'string' || !/^0x[0-9a-f]{16}$/i.test(id)) return;
    if (device && id !== device) return failed('Multiple devices detected. Stop and review the network.');
    if (!device) {
      device = id;
      log('Device joined. Keep it awake and nearby while Zigbee2MQTT identifies it.');
      close();
    }
    if (event.type !== 'device_interview') return;
    if (event.data.status === 'failed') return failed('Device joined but identification failed. Resume with start to inspect it.');
    if (!interviewed && event.data.status === 'successful') {
      interviewed = true;
      log(event.data.supported ? 'Device identified.' :
        'Device identified. Check Zigbee2MQTT for device support.');
      progress();
    }
  }
  broker.on('publish', receive);
  request(seconds);
  return {
    stop,
    get complete() { return Boolean(device && closed && interviewed); },
  };
}
