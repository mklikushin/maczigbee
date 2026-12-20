// SPDX-License-Identifier: MIT
// Loaded only in the isolated Zigbee2MQTT process for a timed single-child test.
import {OTRCPDriver} from 'zigbee-on-host';
import {attachSleepy, installDirectOnly} from './sleepy.js';

const start = OTRCPDriver.prototype.startStack;
OTRCPDriver.prototype.startStack = async function () {
  const send = message => { if (process.connected) process.send(message); };
  const fault = () => send({sleepyFault:true});
  // The stack sends its first pair of router broadcasts during startup.
  if (process.env.MACZIGBEE_DIRECT_ONLY === '1') installDirectOnly(this, fault);
  await start.call(this);
  try {
    // Observe three naturally occurring empty polls before changing the hint.
    await attachSleepy(this, sleepy => send({sleepy}), fault, 3);
  } catch {
    // Allow formNetwork to finish marking the driver up for normal shutdown.
    setImmediate(fault);
  }
};
