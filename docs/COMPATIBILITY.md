# Hardware and troubleshooting

## Tested hardware

| Component | Configuration |
| --- | --- |
| Mac | 14-inch MacBook Pro, M4 Pro (Mac16,8), macOS 27.2.1 |
| Radio | Broadcom BCM4388 family, Spinel 4.3, RCP API 11 |
| Software | arm64 Node 22.23.4, Zigbee2MQTT 2.14.2, Zigbee on Host 0.2.4 |
| Device | SONOFF SNZB-02M, firmware 1.0.2, Zigbee channel 15 |

The sensor paired on a new network and reported temperature, humidity, pressure and battery. After a coordinator restart, the three climate readings resumed automatically. Reporting intervals depend on the device.

## Shared radio

maczigbee uses a private macOS interface and needs exclusive access to the Thread radio. If Apple’s Thread service is active, maczigbee exits. Apple Home and Matter-over-Thread can be unavailable while maczigbee is running.

Bluetooth firmware resets interrupted input and audio in early tests. The adapter now serializes transmissions and stops if the Bluetooth service restarts. This cannot prevent the first interruption. Keep an independent way to control the Mac.

## Troubleshooting

| Symptom | What to do |
| --- | --- |
| No TSI interface | Run `maczigbee doctor` to check for an accessible Thread radio. |
| Radio busy | Quit any other coordinator you started. Leave Apple services running. |
| Could not start the coordinator | The radio was found, but Zigbee setup failed before pairing. Include the reason shown in your report. |
| Radio still on from this session | maczigbee tried to switch it off and could not. Restart the Mac before trying again. |
| No device joined | Move the device closer and retry `pair` after shutdown. Start pairing mode when the terminal says **Joining open**. |
| Device joined but configuration failed | Run `start` with the same network folder. Check the device in Zigbee2MQTT. |
| Readings look stale | Check the report time for each field. [Cached values](https://www.zigbee2mqtt.io/guide/configuration/all-settings.html#cache-state) can appear in later messages. |
| Retries exhausted | The coordinator didn’t receive an expected acknowledgment. Wake the sensor briefly and wait for its next report. |
| Bluetooth drops | Stop the coordinator with **Ctrl+C** and check input and audio. |
| Network folder locked | Check for another maczigbee or Zigbee2MQTT process. After a crash, verify both are stopped and back up the folder before moving a stale `.maczigbee.lock` aside. |

Wait for **Radio shutdown verified** before restarting. If the radio still reports busy, leave it idle. Repeated starts can interfere with another owner.

### SONOFF SNZB-02M indicators

A quick button tap checks the connection. Two short flashes mean the device is paired. Repeated pairs of short flashes followed by a long flash mean it is reconnecting. Slow flashing means pairing mode. Holding the button for ten seconds resets the device. [SONOFF manual](https://support.sonoff.tech/snzb-02-m-usermanual/)

## One battery sensor

With one directly connected sleeping device and no routers, use `maczigbee start --direct-only --duration 600` for a ten-minute session. It skips router broadcasts and tracks individual climate reports. For the same polling behavior with router broadcasts, use `--sleepy-child` instead. Both modes require a duration and check the network topology.

The adapter uses [source matching](https://openthread.io/reference/group/radio-operation#otplatradioenablesrcmatch) to tell the sensor whether messages are waiting. If the radio reports a missed MAC acknowledgment for an outgoing APS acknowledgment, the adapter can retry it on the next eligible poll within one second. It never retries an application command this way.

| Counter | Meaning |
| --- | --- |
| `emptyPending` / `empty` | Empty polls with a pending indication out of all empty polls |
| `delivered`, `failed` | Successful and failed indirect transmissions |
| `rejoins`, `announces` | Network rejoin requests and device announcements |
| `ackMisses`, `ackRetried`, `ackRecovered` | Missed, retried and recovered acknowledgments |
| `temperatureReports`, `humidityReports`, `pressureReports` | Incoming reports, including unchanged measurements |
| `aborted` | Transmissions aborted by the radio, also counted in `otherErrors` |
