/*
 * Stage 0 ENet 1.3.x C stub for wasm32-wasip1 headless smoke testing.
 * Replaced in Stage 2 by real libenet 1.3.x compiled with wasi-sdk + enet/web.c.
 */

#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

typedef uint8_t enet_uint8;
typedef uint16_t enet_uint16;
typedef uint32_t enet_uint32;
typedef uint32_t ENetVersion;
typedef int ENetSocket;

typedef struct {
    enet_uint32 host;
    enet_uint16 port;
} ENetAddress;

typedef struct {
    void *data;
    size_t dataLength;
} ENetBuffer;

typedef struct {
    size_t referenceCount;
    enet_uint32 flags;
    enet_uint8 *data;
    size_t dataLength;
    void (*freeCallback)(void *);
    void *userData;
} ENetPacket;

static enet_uint32 g_enet_time = 0;

int enet_initialize(void) { return 0; }
int enet_initialize_with_callbacks(ENetVersion version, const void *inits) {
    (void)version;
    (void)inits;
    return 0;
}
void enet_deinitialize(void) {}
ENetVersion enet_linked_version(void) { return (1u << 16) | (3u << 8) | 17u; }

enet_uint32 enet_time_get(void) { return g_enet_time; }
void enet_time_set(enet_uint32 newTimeBase) { g_enet_time = newTimeBase; }

ENetSocket enet_socket_create(int kind) { (void)kind; return -1; }
int enet_socket_bind(ENetSocket socket, const ENetAddress *address) { (void)socket; (void)address; return -1; }
int enet_socket_get_address(ENetSocket socket, ENetAddress *address) { (void)socket; (void)address; return -1; }
int enet_socket_listen(ENetSocket socket, int backlog) { (void)socket; (void)backlog; return -1; }
ENetSocket enet_socket_accept(ENetSocket socket, ENetAddress *address) { (void)socket; (void)address; return -1; }
int enet_socket_connect(ENetSocket socket, const ENetAddress *address) { (void)socket; (void)address; return -1; }
int enet_socket_send(ENetSocket socket, const ENetAddress *address, const ENetBuffer *buffers, size_t bufferCount) {
    (void)socket; (void)address; (void)buffers; (void)bufferCount; return -1;
}
int enet_socket_receive(ENetSocket socket, ENetAddress *address, ENetBuffer *buffers, size_t bufferCount) {
    (void)socket; (void)address; (void)buffers; (void)bufferCount; return 0;
}
int enet_socket_wait(ENetSocket socket, enet_uint32 *condition, enet_uint32 timeout) {
    (void)socket; (void)timeout;
    if (condition) *condition = 0;
    return 0;
}
int enet_socket_set_option(ENetSocket socket, int option, int value) { (void)socket; (void)option; (void)value; return 0; }
int enet_socket_get_option(ENetSocket socket, int option, int *value) { (void)socket; (void)option; if (value) *value = 0; return 0; }
int enet_socket_shutdown(ENetSocket socket, int how) { (void)socket; (void)how; return 0; }
void enet_socket_destroy(ENetSocket socket) { (void)socket; }
int enet_socketset_select(ENetSocket maxSocket, void *readSet, void *writeSet, enet_uint32 timeout) {
    (void)maxSocket; (void)readSet; (void)writeSet; (void)timeout; return 0;
}

int enet_address_set_host_ip(ENetAddress *address, const char *hostName) {
    (void)hostName;
    if (address) address->host = 0;
    return -1;
}
int enet_address_set_host(ENetAddress *address, const char *hostName) {
    (void)hostName;
    if (address) address->host = 0;
    return -1;
}
int enet_address_get_host_ip(const ENetAddress *address, char *hostName, size_t nameLength) {
    (void)address;
    if (hostName && nameLength > 0) hostName[0] = '\0';
    return -1;
}
int enet_address_get_host(const ENetAddress *address, char *hostName, size_t nameLength) {
    (void)address;
    if (hostName && nameLength > 0) hostName[0] = '\0';
    return -1;
}

ENetPacket *enet_packet_create(const void *data, size_t dataLength, enet_uint32 flags) {
    ENetPacket *p = (ENetPacket *)calloc(1, sizeof(ENetPacket));
    if (!p) return NULL;
    p->flags = flags;
    p->dataLength = dataLength;
    if (dataLength > 0) {
        p->data = (enet_uint8 *)malloc(dataLength);
        if (!p->data) {
            free(p);
            return NULL;
        }
        if (data) memcpy(p->data, data, dataLength);
    }
    return p;
}
void enet_packet_destroy(ENetPacket *packet) {
    if (!packet) return;
    if (packet->freeCallback) packet->freeCallback(packet);
    if (packet->data) free(packet->data);
    free(packet);
}
int enet_packet_resize(ENetPacket *packet, size_t dataLength) {
    if (!packet) return -1;
    enet_uint8 *next = (enet_uint8 *)realloc(packet->data, dataLength);
    if (!next && dataLength > 0) return -1;
    packet->data = next;
    packet->dataLength = dataLength;
    return 0;
}
enet_uint32 enet_crc32(const ENetBuffer *buffers, size_t bufferCount) {
    (void)buffers; (void)bufferCount; return 0;
}

void *enet_host_create(const ENetAddress *address, size_t peerCount, size_t channelLimit,
                       enet_uint32 incomingBandwidth, enet_uint32 outgoingBandwidth) {
    (void)address; (void)peerCount; (void)channelLimit;
    (void)incomingBandwidth; (void)outgoingBandwidth;
    return NULL;
}
void enet_host_destroy(void *host) { (void)host; }
void *enet_host_connect(void *host, const ENetAddress *address, size_t channelCount, enet_uint32 data) {
    (void)host; (void)address; (void)channelCount; (void)data; return NULL;
}
int enet_host_check_events(void *host, void *event) { (void)host; (void)event; return 0; }
int enet_host_service(void *host, void *event, enet_uint32 timeout) { (void)host; (void)event; (void)timeout; return 0; }
void enet_host_flush(void *host) { (void)host; }
void enet_host_broadcast(void *host, enet_uint8 channelID, ENetPacket *packet) {
    (void)host; (void)channelID;
    if (packet && packet->referenceCount == 0) enet_packet_destroy(packet);
}
void enet_host_compress(void *host, const void *compressor) { (void)host; (void)compressor; }
int enet_host_compress_with_range_coder(void *host) { (void)host; return 0; }
void enet_host_channel_limit(void *host, size_t channelLimit) { (void)host; (void)channelLimit; }
void enet_host_bandwidth_limit(void *host, enet_uint32 incomingBandwidth, enet_uint32 outgoingBandwidth) {
    (void)host; (void)incomingBandwidth; (void)outgoingBandwidth;
}

int enet_peer_send(void *peer, enet_uint8 channelID, ENetPacket *packet) {
    (void)peer; (void)channelID;
    if (packet && packet->referenceCount == 0) enet_packet_destroy(packet);
    return -1;
}
ENetPacket *enet_peer_receive(void *peer, enet_uint8 *channelID) { (void)peer; (void)channelID; return NULL; }
void enet_peer_ping(void *peer) { (void)peer; }
void enet_peer_ping_interval(void *peer, enet_uint32 pingInterval) { (void)peer; (void)pingInterval; }
void enet_peer_timeout(void *peer, enet_uint32 timeoutLimit, enet_uint32 timeoutMinimum, enet_uint32 timeoutMaximum) {
    (void)peer; (void)timeoutLimit; (void)timeoutMinimum; (void)timeoutMaximum;
}
void enet_peer_reset(void *peer) { (void)peer; }
void enet_peer_disconnect(void *peer, enet_uint32 data) { (void)peer; (void)data; }
void enet_peer_disconnect_now(void *peer, enet_uint32 data) { (void)peer; (void)data; }
void enet_peer_disconnect_later(void *peer, enet_uint32 data) { (void)peer; (void)data; }
void enet_peer_throttle_configure(void *peer, enet_uint32 interval, enet_uint32 acceleration, enet_uint32 deceleration) {
    (void)peer; (void)interval; (void)acceleration; (void)deceleration;
}

void *enet_range_coder_create(void) { return NULL; }
void enet_range_coder_destroy(void *context) { (void)context; }
size_t enet_range_coder_compress(void *context, const ENetBuffer *inBuffers, size_t inBufferCount,
                                 size_t inLimit, enet_uint8 *outData, size_t outLimit) {
    (void)context; (void)inBuffers; (void)inBufferCount; (void)inLimit; (void)outData; (void)outLimit; return 0;
}
size_t enet_range_coder_decompress(void *context, const enet_uint8 *inData, size_t inLimit,
                                   enet_uint8 *outData, size_t outLimit) {
    (void)context; (void)inData; (void)inLimit; (void)outData; (void)outLimit; return 0;
}
