// SPDX-License-Identifier: MIT
// One local TSI channel, one inherited connection to the coordinator supervisor.
// There is no public socket, network discovery, or capture file in this helper.
#include "channel.h"
#include <CoreFoundation/CoreFoundation.h>
#include <IOKit/IOKitLib.h>
#include <errno.h>
#include <signal.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/event.h>
#include <sys/socket.h>
#include <unistd.h>

enum { CONTROL = 3, MAX_FRAME = 2048 };
static channel_ref radio;
static ring_ref receive_ring, send_ring;
static uint64_t capacity;

static void fail(const char *why) {
    fprintf(stderr, "maczigbee: %s\n", why);
    exit(1);
}

static bool locate(uuid_t identifier) {
    CFMutableDictionaryRef query = IOServiceMatching("AppleConvergedIPCInterface");
    if (!query) return false;
    CFDictionarySetValue(query, CFSTR("ACIPCInterfaceProtocol"), CFSTR("tsi"));
    io_service_t service = IOServiceGetMatchingService(kIOMainPortDefault, query);
    if (!service) return false;
    CFTypeRef value = IORegistryEntrySearchCFProperty(service, kIOServicePlane,
        CFSTR("IOSkywalkNexusUUID"), kCFAllocatorDefault, kIORegistryIterateRecursively);
    IOObjectRelease(service);
    if (!value) return false;
    char text[64];
    bool valid = CFGetTypeID(value) == CFStringGetTypeID()
        && CFStringGetCString(value, text, sizeof(text), kCFStringEncodingUTF8)
        && uuid_parse(text, identifier) == 0;
    CFRelease(value);
    return valid;
}

static void release_radio(void) {
    if (radio) os_channel_destroy(radio);
}

static int acquire(const uuid_t id) {
    radio = os_channel_create(id, 0);
    if (!radio) fail("Cannot open the built-in radio. It may already be in use.");
    atexit(release_radio);
    attr_ref attr = os_channel_attr_create();
    if (!attr) fail("Channel metadata unavailable.");
    bool ok = os_channel_read_attr(radio, attr) == 0 &&
              os_channel_attr_get(attr, BUFFER_SIZE, &capacity) == 0;
    os_channel_attr_destroy(attr);
    if (!ok || capacity < 8 || capacity > UINT16_MAX) fail("Unsupported radio buffer size.");
    receive_ring = os_channel_rx_ring(radio, os_channel_ring_id(radio, FIRST_RX));
    send_ring = os_channel_tx_ring(radio, os_channel_ring_id(radio, FIRST_TX));
    int fd = os_channel_get_fd(radio);
    if (fd < 0 || !receive_ring || !send_ring) fail("Incomplete channel layout.");
    return fd;
}

static void commit(ring_ref ring, slot_ref slot, int direction) {
    if (os_channel_advance_slot(ring, slot) || os_channel_sync(radio, direction))
        fail("Radio connection failed. Check Bluetooth and leave the coordinator stopped.");
}

static void deliver(void) {
    slot_layout item = {0};
    slot_ref slot = os_channel_get_next_slot(receive_ring, NULL, &item);
    if (!slot) return; // A readiness notification can outlive its slot.
    if (!item.address || item.length > capacity || item.length > MAX_FRAME)
        fail("Invalid radio response size.");
    const uint8_t *src = (const uint8_t *)(uintptr_t)item.address;
    for (size_t pos = 0; pos < item.length;) {
        ssize_t n = write(CONTROL, src + pos, item.length - pos);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) exit(1);
        pos += (size_t)n;
    }
    commit(receive_ring, slot, CONSUME);
}

// A bounded retry is safe only before a slot has been reserved.
static void submit(const uint8_t *data, size_t count) {
    slot_layout item = {0};
    slot_ref slot = NULL;
    for (unsigned attempt = 0; attempt < 25; attempt++) {
        slot = os_channel_get_next_slot(send_ring, NULL, &item);
        if (slot) break;
        if (os_channel_sync(radio, SUBMIT)) fail("Transmit ring unavailable.");
        usleep(2000 + 1000 * attempt);
    }
    if (!slot || !item.address) fail("The transmit ring stayed busy. Restart when the radio is idle.");
    memcpy((void *)(uintptr_t)item.address, data, count);
    item.length = (uint16_t)count;
    os_channel_set_slot_properties(send_ring, slot, &item);
    commit(send_ring, slot, SUBMIT);
}

static bool read_all(uint8_t *bytes, size_t count) {
    while (count) {
        ssize_t n = read(CONTROL, bytes, count);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) return false;
        bytes += n;
        count -= (size_t)n;
    }
    return true;
}

static bool command(void) {
    uint8_t header[2], bytes[MAX_FRAME];
    if (!read_all(header, 2)) return false;
    size_t size = ((size_t)header[0] << 8) | header[1];
    if (size < 5 || size > MAX_FRAME || size > capacity) fail("Invalid local command length.");
    if (!read_all(bytes, size)) return false;
    if (bytes[0] != 0x7e || bytes[size-1] != 0x7e) fail("Bad coordinator framing.");
    submit(bytes, size);
    return true;
}

int main(int argc, char **argv) {
    if (geteuid() == 0) fail("Use a normal macOS account.");
    uuid_t id;
    if (!locate(id)) fail("No TSI radio interface found on this Mac.");
    if (argc == 2 && strcmp(argv[1], "--check") == 0) return 0;
    struct sockaddr_storage peer;
    socklen_t length = sizeof(peer);
    if (argc != 1 || getpeername(CONTROL, (struct sockaddr *)&peer, &length) ||
        peer.ss_family != AF_UNIX) fail("Start this helper through maczigbee.");
    signal(SIGPIPE, SIG_IGN);
    struct timeval timeout = { .tv_sec = 2 };
    if (setsockopt(CONTROL, SOL_SOCKET, SO_SNDTIMEO, &timeout, sizeof(timeout)) ||
        setsockopt(CONTROL, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout)))
        fail("Cannot configure the local connection.");
    int device = acquire(id), events = kqueue();
    struct kevent interest[2], ready[2];
    EV_SET(&interest[0], CONTROL, EVFILT_READ, EV_ADD, 0, 0, NULL);
    EV_SET(&interest[1], device, EVFILT_READ, EV_ADD, 0, 0, NULL);
    if (events < 0 || kevent(events, interest, 2, NULL, 0, NULL) < 0)
        fail("Cannot subscribe to radio events.");
    while (true) {
        int n = kevent(events, NULL, 0, ready, 2, NULL);
        if (n < 0 && errno == EINTR) continue;
        if (n < 0) fail("Lost radio connection.");
        for (int i = 0; i < n; i++) {
            if (ready[i].flags & EV_ERROR) fail("Radio event error.");
            if (ready[i].ident == CONTROL) {
                if (!command()) return 0;
            } else {
                if (ready[i].flags & EV_EOF) fail("Radio closed.");
                deliver();
            }
        }
    }
}
