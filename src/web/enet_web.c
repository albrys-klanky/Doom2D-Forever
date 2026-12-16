/*
 * Doom 2D Forever — Real libenet 1.3.18 WebAssembly Virtual Socket Backend
 *
 * Replaces ENet's POSIX unix.c on wasm32-wasip1. All ENet protocol logic
 * (callbacks.c, compress.c, host.c, list.c, packet.c, peer.c, protocol.c)
 * compiles unmodified from upstream lsalzman/enet v1.3.18 and talks to the
 * browser's NetRouter / WebRTC DataChannel stack via d2df_web.net_* imports.
 *
 * Blocking enet_socket_wait(..., timeout > 0) yields via d2df_web.sys_yield,
 * integrating seamlessly with Binaryen Asyncify so connection handshakes and
 * in-game WAD downloads never freeze the browser main thread.
 */

#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#define ENET_BUILDING_LIB 1
#include "enet/enet.h"
#include "enet/time.h"

/* --------------------------------------------------------------------------
 * Browser host imports (module "d2df_web")
 * -------------------------------------------------------------------------- */

extern double web_sys_get_ticks(void)
    __attribute__((import_module("d2df_web"), import_name("sys_get_ticks")));

extern void web_sys_yield(int ms)
    __attribute__((import_module("d2df_web"), import_name("sys_yield")));

extern int web_net_socket_create(int sock_type)
    __attribute__((import_module("d2df_web"), import_name("net_socket_create")));

extern int web_net_socket_bind(int sock, uint32_t host_be, uint32_t port)
    __attribute__((import_module("d2df_web"), import_name("net_socket_bind")));

extern int web_net_socket_get_address(int sock, uint32_t *host_be_out, uint32_t *port_out)
    __attribute__((import_module("d2df_web"), import_name("net_socket_get_address")));

extern int web_net_socket_destroy(int sock)
    __attribute__((import_module("d2df_web"), import_name("net_socket_destroy")));

extern int web_net_socket_send(int sock, uint32_t dst_host_be, uint32_t dst_port,
                               const uint8_t *data, uint32_t len)
    __attribute__((import_module("d2df_web"), import_name("net_socket_send")));

extern int web_net_socket_receive(int sock, uint32_t *src_host_be_out, uint32_t *src_port_out,
                                  uint8_t *buf, uint32_t max_len)
    __attribute__((import_module("d2df_web"), import_name("net_socket_receive")));

extern int web_net_socket_poll(int sock)
    __attribute__((import_module("d2df_web"), import_name("net_socket_poll")));

extern int web_net_resolve_host(const char *name, uint32_t *host_be_out)
    __attribute__((import_module("d2df_web"), import_name("net_resolve_host")));

/* --------------------------------------------------------------------------
 * Time & Initialization
 * -------------------------------------------------------------------------- */

static enet_uint32 g_time_base = 0;
static enet_uint32 g_seed_counter = 0x9E3779B9u;

static enet_uint32 raw_time_ms(void) {
    double t = web_sys_get_ticks();
    if (t < 0.0) t = 0.0;
    return (enet_uint32)((uint64_t)t & 0xFFFFFFFFu);
}

int enet_initialize(void) {
    g_time_base = 0;
    return 0;
}

void enet_deinitialize(void) {
}

enet_uint32 enet_host_random_seed(void) {
    g_seed_counter = g_seed_counter * 1664525u + 1013904223u;
    return raw_time_ms() ^ g_seed_counter;
}

enet_uint32 enet_time_get(void) {
    return raw_time_ms() - g_time_base;
}

void enet_time_set(enet_uint32 new_time_base) {
    g_time_base = raw_time_ms() - new_time_base;
}

/* --------------------------------------------------------------------------
 * IPv4 Address Helpers (ENetAddress.host is network byte order: a|b<<8|c<<16|d<<24)
 * -------------------------------------------------------------------------- */

static int parse_ipv4_be(const char *str, uint32_t *out_be) {
    if (!str || !*str || !out_be) return -1;

    uint32_t parts[4] = {0, 0, 0, 0};
    int part = 0;
    const char *p = str;

    while (*p) {
        if (part >= 4) return -1;
        if (*p < '0' || *p > '9') return -1;

        uint32_t val = 0;
        int digits = 0;
        while (*p >= '0' && *p <= '9') {
            val = val * 10u + (uint32_t)(*p - '0');
            if (val > 255u) return -1;
            digits++;
            if (digits > 3) return -1;
            p++;
        }
        parts[part++] = val;

        if (*p == '.') {
            if (part >= 4) return -1;
            p++;
            if (*p == '\0') return -1;
        } else if (*p != '\0') {
            return -1;
        }
    }

    if (part != 4) return -1;
    *out_be = (parts[0]) | (parts[1] << 8) | (parts[2] << 16) | (parts[3] << 24);
    return 0;
}

int enet_address_set_host_ip(ENetAddress *address, const char *name) {
    if (!address || !name) return -1;
    uint32_t ip_be = 0;
    if (parse_ipv4_be(name, &ip_be) != 0) return -1;
    address->host = ip_be;
    return 0;
}

int enet_address_set_host(ENetAddress *address, const char *name) {
    if (!address || !name) return -1;
    if (enet_address_set_host_ip(address, name) == 0) {
        return 0;
    }
    uint32_t ip_be = 0;
    if (web_net_resolve_host(name, &ip_be) == 0) {
        address->host = ip_be;
        return 0;
    }
    return -1;
}

int enet_address_get_host_ip(const ENetAddress *address, char *name, size_t nameLength) {
    if (!address || !name || nameLength == 0) return -1;
    uint32_t h = address->host;
    int n = snprintf(name, nameLength, "%u.%u.%u.%u",
                     (unsigned)(h & 0xFFu),
                     (unsigned)((h >> 8) & 0xFFu),
                     (unsigned)((h >> 16) & 0xFFu),
                     (unsigned)((h >> 24) & 0xFFu));
    if (n < 0 || (size_t)n >= nameLength) return -1;
    return 0;
}

int enet_address_get_host(const ENetAddress *address, char *name, size_t nameLength) {
    return enet_address_get_host_ip(address, name, nameLength);
}

/* --------------------------------------------------------------------------
 * Virtual UDP Socket Layer
 * -------------------------------------------------------------------------- */

static uint8_t g_tx_scratch[65536];
static uint8_t g_rx_scratch[65536];

ENetSocket enet_socket_create(ENetSocketType type) {
    int sock = web_net_socket_create((int)type);
    return sock >= 0 ? (ENetSocket)sock : ENET_SOCKET_NULL;
}

int enet_socket_bind(ENetSocket socket, const ENetAddress *address) {
    if (socket == ENET_SOCKET_NULL) return -1;
    uint32_t host_be = address ? address->host : ENET_HOST_ANY;
    uint32_t port = address ? (uint32_t)address->port : 0u;
    return web_net_socket_bind((int)socket, host_be, port);
}

int enet_socket_get_address(ENetSocket socket, ENetAddress *address) {
    if (socket == ENET_SOCKET_NULL || !address) return -1;
    uint32_t host_be = 0;
    uint32_t port = 0;
    if (web_net_socket_get_address((int)socket, &host_be, &port) != 0) {
        return -1;
    }
    address->host = host_be;
    address->port = (enet_uint16)(port & 0xFFFFu);
    return 0;
}

int enet_socket_listen(ENetSocket socket, int backlog) {
    (void)socket;
    (void)backlog;
    return -1;
}

ENetSocket enet_socket_accept(ENetSocket socket, ENetAddress *address) {
    (void)socket;
    (void)address;
    return ENET_SOCKET_NULL;
}

int enet_socket_connect(ENetSocket socket, const ENetAddress *address) {
    (void)socket;
    (void)address;
    return -1;
}

int enet_socket_set_option(ENetSocket socket, ENetSocketOption option, int value) {
    (void)option;
    (void)value;
    if (socket == ENET_SOCKET_NULL) return -1;
    return 0;
}

int enet_socket_get_option(ENetSocket socket, ENetSocketOption option, int *value) {
    if (socket == ENET_SOCKET_NULL || !value) return -1;
    if (option == ENET_SOCKOPT_ERROR) {
        *value = 0;
        return 0;
    }
    return -1;
}

int enet_socket_shutdown(ENetSocket socket, ENetSocketShutdown how) {
    (void)how;
    if (socket == ENET_SOCKET_NULL) return -1;
    return 0;
}

void enet_socket_destroy(ENetSocket socket) {
    if (socket != ENET_SOCKET_NULL) {
        web_net_socket_destroy((int)socket);
    }
}

int enet_socket_send(ENetSocket socket,
                     const ENetAddress *address,
                     const ENetBuffer *buffers,
                     size_t bufferCount) {
    if (socket == ENET_SOCKET_NULL || !address || !buffers || bufferCount == 0) {
        return -1;
    }

    if (bufferCount == 1) {
        const uint8_t *ptr = (const uint8_t *)buffers[0].data;
        size_t len = buffers[0].dataLength;
        if (len > sizeof(g_tx_scratch)) return -1;
        return web_net_socket_send((int)socket, address->host, (uint32_t)address->port,
                                   ptr, (uint32_t)len);
    }

    size_t total = 0;
    for (size_t i = 0; i < bufferCount; i++) {
        size_t len = buffers[i].dataLength;
        if (len > sizeof(g_tx_scratch) - total) {
            return -1;
        }
        if (len > 0 && buffers[i].data) {
            memcpy(g_tx_scratch + total, buffers[i].data, len);
            total += len;
        }
    }

    return web_net_socket_send((int)socket, address->host, (uint32_t)address->port,
                               g_tx_scratch, (uint32_t)total);
}

int enet_socket_receive(ENetSocket socket,
                        ENetAddress *address,
                        ENetBuffer *buffers,
                        size_t bufferCount) {
    if (socket == ENET_SOCKET_NULL || !buffers || bufferCount == 0) {
        return -1;
    }

    uint32_t src_host_be = 0;
    uint32_t src_port = 0;

    if (bufferCount == 1) {
        int r = web_net_socket_receive((int)socket, &src_host_be, &src_port,
                                       (uint8_t *)buffers[0].data,
                                       (uint32_t)buffers[0].dataLength);
        if (r > 0 && address) {
            address->host = src_host_be;
            address->port = (enet_uint16)(src_port & 0xFFFFu);
        }
        return r;
    }

    size_t cap = 0;
    for (size_t i = 0; i < bufferCount; i++) {
        cap += buffers[i].dataLength;
    }
    if (cap > sizeof(g_rx_scratch)) cap = sizeof(g_rx_scratch);

    int r = web_net_socket_receive((int)socket, &src_host_be, &src_port,
                                   g_rx_scratch, (uint32_t)cap);
    if (r <= 0) return r;

    size_t remaining = (size_t)r;
    size_t offset = 0;
    for (size_t i = 0; i < bufferCount && remaining > 0; i++) {
        size_t chunk = buffers[i].dataLength;
        if (chunk > remaining) chunk = remaining;
        if (chunk > 0 && buffers[i].data) {
            memcpy(buffers[i].data, g_rx_scratch + offset, chunk);
        }
        offset += chunk;
        remaining -= chunk;
    }

    if (address) {
        address->host = src_host_be;
        address->port = (enet_uint16)(src_port & 0xFFFFu);
    }
    return r;
}

int enet_socket_wait(ENetSocket socket, enet_uint32 *condition, enet_uint32 timeout) {
    if (socket == ENET_SOCKET_NULL || !condition) return -1;

    enet_uint32 wanted = *condition;
    enet_uint32 ready = ENET_SOCKET_WAIT_NONE;

    int poll_mask = web_net_socket_poll((int)socket);
    if (poll_mask < 0) return -1;

    if ((wanted & ENET_SOCKET_WAIT_SEND) && (poll_mask & 2)) {
        ready |= ENET_SOCKET_WAIT_SEND;
    }
    if ((wanted & ENET_SOCKET_WAIT_RECEIVE) && (poll_mask & 1)) {
        ready |= ENET_SOCKET_WAIT_RECEIVE;
    }

    if (ready != ENET_SOCKET_WAIT_NONE || timeout == 0) {
        *condition = ready;
        return 0;
    }

    enet_uint32 start = enet_time_get();
    for (;;) {
        enet_uint32 now = enet_time_get();
        enet_uint32 elapsed = ENET_TIME_DIFFERENCE(now, start);
        if (elapsed >= timeout) {
            break;
        }

        enet_uint32 rem = timeout - elapsed;
        int step = rem > 12u ? 12 : (int)rem;
        if (step < 1) step = 1;

        /* Asyncify-compatible yield back to browser event loop */
        web_sys_yield(step);

        poll_mask = web_net_socket_poll((int)socket);
        if (poll_mask < 0) return -1;

        if ((wanted & ENET_SOCKET_WAIT_RECEIVE) && (poll_mask & 1)) {
            ready |= ENET_SOCKET_WAIT_RECEIVE;
            break;
        }
        if ((wanted & ENET_SOCKET_WAIT_SEND) && (poll_mask & 2)) {
            ready |= ENET_SOCKET_WAIT_SEND;
            break;
        }
    }

    *condition = ready;
    return 0;
}

int enet_socketset_select(ENetSocket maxSocket,
                          ENetSocketSet *readSet,
                          ENetSocketSet *writeSet,
                          enet_uint32 timeout) {
    int count = 0;
    if (maxSocket < 0) return 0;

    enet_uint32 start = enet_time_get();
    for (;;) {
        count = 0;
        for (int fd = 0; fd <= maxSocket && fd < FD_SETSIZE; fd++) {
            int want_r = readSet && ENET_SOCKETSET_CHECK(*readSet, fd);
            int want_w = writeSet && ENET_SOCKETSET_CHECK(*writeSet, fd);
            if (!want_r && !want_w) continue;

            int poll_mask = web_net_socket_poll(fd);
            int is_r = (poll_mask > 0) && (poll_mask & 1);
            int is_w = (poll_mask > 0) && (poll_mask & 2);
            if (want_r && is_r) count++;
            if (want_w && is_w) count++;
        }

        if (count > 0 || timeout == 0) break;

        enet_uint32 elapsed = ENET_TIME_DIFFERENCE(enet_time_get(), start);
        if (elapsed >= timeout) break;

        enet_uint32 rem = timeout - elapsed;
        web_sys_yield(rem > 12u ? 12 : (int)rem);
    }

    count = 0;
    for (int fd = 0; fd <= maxSocket && fd < FD_SETSIZE; fd++) {
        int want_r = readSet && ENET_SOCKETSET_CHECK(*readSet, fd);
        int want_w = writeSet && ENET_SOCKETSET_CHECK(*writeSet, fd);
        if (!want_r && !want_w) continue;

        int poll_mask = web_net_socket_poll(fd);
        if (want_r) {
            if (poll_mask > 0 && (poll_mask & 1)) {
                count++;
            } else {
                ENET_SOCKETSET_REMOVE(*readSet, fd);
            }
        }
        if (want_w) {
            if (poll_mask > 0 && (poll_mask & 2)) {
                count++;
            } else {
                ENET_SOCKETSET_REMOVE(*writeSet, fd);
            }
        }
    }

    return count;
}
