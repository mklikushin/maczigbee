# Local data and radio access

Only `pair` and `start` use the radio. The Mac shares its controller with Bluetooth, so audio and input can disconnect. The coordinator stops if the Bluetooth service restarts. [Hardware details](docs/COMPATIBILITY.md)

maczigbee runs under your account. It needs no sudo, system extension, firmware change, or change to System Integrity Protection. The helper is compiled in a temporary directory and removed on normal exit. It checks for a local Thread interface and refuses a busy radio. The CLI monitors the Apple Thread service and requests shutdown if it starts.

Use only devices and networks you control. Open joining only when you are ready and close it promptly. Anyone within radio range may try to join while it is open.

The web app and MQTT broker bind to loopback and have no login by default. Other processes on this Mac can reach them. Use a trusted single-user machine. Keep them off shared networks and avoid forwarding their ports. The temporary connection used by Zigbee2MQTT is checked against the child process before it reaches the radio.

Keep the network directory private. It contains network keys, device addresses, state and measurements. A backup is sensitive too. Avoid sharing unredacted logs, customer data, device databases, URLs containing tokens or radio dumps. Use a dedicated directory and stop the coordinator before backing up the whole directory.

For a security issue, use GitHub private vulnerability reporting if the project has enabled it. Otherwise request a private point of contact without posting sensitive details. No security response time or production support is promised for this experimental release.
