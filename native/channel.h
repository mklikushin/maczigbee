// SPDX-License-Identifier: MIT
// Minimal Darwin ABI declarations. See Apple's XNU bsd/skywalk/channel/os_channel.h.
// The Command Line Tools export these symbols but omit the private header.
#pragma once
#include <stdint.h>
#include <uuid/uuid.h>

typedef struct channel *channel_ref;
typedef struct ring *ring_ref;
typedef struct slot *slot_ref;
typedef struct attributes *attr_ref;

// Byte offsets required by the arm64 channel ABI.
typedef struct {
    uint16_t flags, length;
    uint32_t index;
    uint64_t indirect, address, metadata;
    uint8_t reserved[32];
} slot_layout;
_Static_assert(sizeof(slot_layout) == 64 && __builtin_offsetof(slot_layout, address) == 16,
               "unexpected channel slot layout");

enum { FIRST_TX = 0, FIRST_RX = 2, BUFFER_SIZE = 4 };
enum { SUBMIT = 0, CONSUME = 1 };

extern channel_ref os_channel_create(const uuid_t, uint16_t);
extern void os_channel_destroy(channel_ref);
extern int os_channel_get_fd(channel_ref);
extern attr_ref os_channel_attr_create(void);
extern void os_channel_attr_destroy(attr_ref);
extern int os_channel_read_attr(channel_ref, attr_ref);
extern int os_channel_attr_get(attr_ref, int, uint64_t *);
extern uint32_t os_channel_ring_id(channel_ref, int);
extern ring_ref os_channel_tx_ring(channel_ref, uint32_t);
extern ring_ref os_channel_rx_ring(channel_ref, uint32_t);
extern slot_ref os_channel_get_next_slot(ring_ref, slot_ref, slot_layout *);
extern void os_channel_set_slot_properties(ring_ref, slot_ref, const slot_layout *);
extern int os_channel_advance_slot(ring_ref, slot_ref);
extern int os_channel_sync(channel_ref, int);
