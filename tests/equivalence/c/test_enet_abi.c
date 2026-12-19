/*
 * ENet 1.3.18 ABI & Socket Layer Equivalence Test (Native libenet vs WASM enet_web.c)
 *
 * Compiled for:
 *  1) Native Linux x86_64 linked against system -lenet
 *  2) WASM32 (wasi-sdk clang) linked against upstream enet v1.3.18 + src/web/enet_web.c
 *     with an in-process mock virtual UDP loopback fabric implementing d2df_web.*
 *
 * Prints canonical lines that MUST match byte-for-byte between Native and WASM32,
 * plus executes a full real ENet 1.3.18 Server <-> Client reliable/unreliable handshake
 * and message exchange over the WASM enet_web.c virtual socket backend.
 */

#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <enet/enet.h>

#ifdef __wasm__
/* In-memory mock implementation of d2df_web.* imports for standalone Wasmtime execution */
#define MAX_MOCK_SOCKS 32
#define MAX_MOCK_QUEUE 64
#define MAX_MOCK_PKT   4096

typedef struct {
    uint32_t src_host_be;
    uint32_t src_port;
    uint32_t len;
    uint8_t  data[MAX_MOCK_PKT];
} MockPkt;

typedef struct {
    int used;
    uint32_t bound_host_be;
    uint32_t bound_port;
    int head;
    int tail;
    int count;
    MockPkt queue[MAX_MOCK_QUEUE];
} MockSock;

static MockSock g_socks[MAX_MOCK_SOCKS];
static uint32_t g_next_ephemeral_port = 40000;
static double g_mock_ticks_ms = 1000.0;

double web_sys_get_ticks(void) {
    return g_mock_ticks_ms;
}

void web_sys_yield(int ms) {
    g_mock_ticks_ms += (ms > 0 ? (double)ms : 1.0);
}

int web_net_socket_create(int sock_type) {
    (void)sock_type;
    for (int i = 1; i < MAX_MOCK_SOCKS; i++) {
        if (!g_socks[i].used) {
            memset(&g_socks[i], 0, sizeof(MockSock));
            g_socks[i].used = 1;
            return i;
        }
    }
    return -1;
}

int web_net_socket_bind(int sock, uint32_t host_be, uint32_t port) {
    if (sock <= 0 || sock >= MAX_MOCK_SOCKS || !g_socks[sock].used) return -1;
    g_socks[sock].bound_host_be = host_be;
    g_socks[sock].bound_port = (port == 0) ? g_next_ephemeral_port++ : port;
    return 0;
}

int web_net_socket_get_address(int sock, uint32_t *host_be_out, uint32_t *port_out) {
    if (sock <= 0 || sock >= MAX_MOCK_SOCKS || !g_socks[sock].used) return -1;
    if (host_be_out) *host_be_out = g_socks[sock].bound_host_be;
    if (port_out) *port_out = g_socks[sock].bound_port;
    return 0;
}

int web_net_socket_destroy(int sock) {
    if (sock <= 0 || sock >= MAX_MOCK_SOCKS) return -1;
    g_socks[sock].used = 0;
    return 0;
}

int web_net_socket_send(int sock, uint32_t dst_host_be, uint32_t dst_port,
                        const uint8_t *data, uint32_t len) {
    if (sock <= 0 || sock >= MAX_MOCK_SOCKS || !g_socks[sock].used) return -1;
    if (len > MAX_MOCK_PKT) return -1;
    if (g_socks[sock].bound_port == 0) {
        g_socks[sock].bound_port = g_next_ephemeral_port++;
        g_socks[sock].bound_host_be = 0x0100007Fu; /* 127.0.0.1 */
    }
    uint32_t src_host = g_socks[sock].bound_host_be ? g_socks[sock].bound_host_be : 0x0100007Fu;
    uint32_t src_port = g_socks[sock].bound_port;

    for (int i = 1; i < MAX_MOCK_SOCKS; i++) {
        if (!g_socks[i].used) continue;
        if (g_socks[i].bound_port != dst_port) continue;
        if (g_socks[i].bound_host_be != 0 && g_socks[i].bound_host_be != dst_host_be) continue;
        if (g_socks[i].count < MAX_MOCK_QUEUE) {
            MockPkt *p = &g_socks[i].queue[g_socks[i].tail];
            p->src_host_be = src_host;
            p->src_port = src_port;
            p->len = len;
            memcpy(p->data, data, len);
            g_socks[i].tail = (g_socks[i].tail + 1) % MAX_MOCK_QUEUE;
            g_socks[i].count++;
        }
        return (int)len;
    }
    return (int)len;
}

int web_net_socket_receive(int sock, uint32_t *src_host_be_out, uint32_t *src_port_out,
                           uint8_t *buf, uint32_t max_len) {
    if (sock <= 0 || sock >= MAX_MOCK_SOCKS || !g_socks[sock].used) return -1;
    if (g_socks[sock].count == 0) return 0;
    MockPkt *p = &g_socks[sock].queue[g_socks[sock].head];
    uint32_t n = p->len < max_len ? p->len : max_len;
    memcpy(buf, p->data, n);
    if (src_host_be_out) *src_host_be_out = p->src_host_be;
    if (src_port_out) *src_port_out = p->src_port;
    g_socks[sock].head = (g_socks[sock].head + 1) % MAX_MOCK_QUEUE;
    g_socks[sock].count--;
    return (int)n;
}

int web_net_socket_poll(int sock) {
    if (sock <= 0 || sock >= MAX_MOCK_SOCKS || !g_socks[sock].used) return -1;
    return 2 | (g_socks[sock].count > 0 ? 1 : 0);
}

int web_net_resolve_host(const char *name, uint32_t *host_be_out) {
    if (!name || !host_be_out) return -1;
    if (strcmp(name, "localhost") == 0) {
        *host_be_out = 0x0100007Fu; /* 127.0.0.1 */
        return 0;
    }
    return -1;
}
#endif

static void check_ip_roundtrip(const char *ip_str) {
    ENetAddress addr;
    memset(&addr, 0, sizeof(addr));
    int rc = enet_address_set_host_ip(&addr, ip_str);
    char out[64] = {0};
    int rc2 = (rc == 0) ? enet_address_get_host_ip(&addr, out, sizeof(out)) : -1;
    printf("IP_RT %s rc=%d host=0x%08x out=%s rc2=%d\n",
           ip_str, rc, (unsigned)addr.host, rc2 == 0 ? out : "ERR", rc2);
}

static void check_invalid_ip(const char *ip_str) {
    ENetAddress addr;
    memset(&addr, 0, sizeof(addr));
    int rc = enet_address_set_host_ip(&addr, ip_str);
    printf("IP_INV %s rejected=%d\n", ip_str, rc != 0 ? 1 : 0);
}

int main(void) {
    if (enet_initialize() != 0) {
        fprintf(stderr, "enet_initialize failed\n");
        return 1;
    }

    /* 1. Wire-format ABI invariants (must match identically between 64-bit Linux & 32-bit WASM!) */
    printf("ABI ENetAddress=%zu host_off=%zu port_off=%zu\n",
           sizeof(ENetAddress), offsetof(ENetAddress, host), offsetof(ENetAddress, port));
    printf("ABI ENetProtocolHeader=%zu Connect=%zu VerifyConnect=%zu SendReliable=%zu Disconnect=%zu\n",
           sizeof(ENetProtocolHeader),
           sizeof(ENetProtocolConnect),
           sizeof(ENetProtocolVerifyConnect),
           sizeof(ENetProtocolSendReliable),
           sizeof(ENetProtocolDisconnect));
    printf("ABI CONST HOST_ANY=%u MAX_CHAN=%u EV=%d,%d,%d,%d\n",
           (unsigned)ENET_HOST_ANY,
           (unsigned)ENET_PROTOCOL_MAXIMUM_CHANNEL_COUNT,
           (int)ENET_EVENT_TYPE_NONE,
           (int)ENET_EVENT_TYPE_CONNECT,
           (int)ENET_EVENT_TYPE_DISCONNECT,
           (int)ENET_EVENT_TYPE_RECEIVE);

    /* 2. IPv4 parsing/formatting parity */
    check_ip_roundtrip("0.0.0.0");
    check_ip_roundtrip("127.0.0.1");
    check_ip_roundtrip("10.200.0.1");
    check_ip_roundtrip("10.201.0.42");
    check_ip_roundtrip("255.255.255.255");
    check_invalid_ip("256.0.0.1");
    check_invalid_ip("1.2.3");
    check_invalid_ip("1.2.3.4.5");
    check_invalid_ip("not.an.ip.addr");
    check_invalid_ip("");

    /* 3. Scatter-gather UDP send/receive + enet_socket_wait + enet_socketset_select */
    ENetSocket s1 = enet_socket_create(ENET_SOCKET_TYPE_DATAGRAM);
    ENetSocket s2 = enet_socket_create(ENET_SOCKET_TYPE_DATAGRAM);
    if (s1 == ENET_SOCKET_NULL || s2 == ENET_SOCKET_NULL) {
        fprintf(stderr, "enet_socket_create failed\n");
        return 2;
    }

    ENetAddress bind1, bind2, bound1, bound2;
    enet_address_set_host_ip(&bind1, "127.0.0.1"); bind1.port = 0;
    enet_address_set_host_ip(&bind2, "127.0.0.1"); bind2.port = 0;
    if (enet_socket_bind(s1, &bind1) != 0 || enet_socket_bind(s2, &bind2) != 0) {
        fprintf(stderr, "enet_socket_bind failed\n");
        return 3;
    }
    if (enet_socket_get_address(s1, &bound1) != 0 || enet_socket_get_address(s2, &bound2) != 0) {
        fprintf(stderr, "enet_socket_get_address failed\n");
        return 4;
    }

    const char partA[] = "DOOM2DF_";
    const char partB[] = "SCATTER_";
    const char partC[] = "GATHER_188";
    ENetBuffer tx[3] = {
        { (void *)partA, strlen(partA) },
        { (void *)partB, strlen(partB) },
        { (void *)partC, strlen(partC) }
    };
    int sent = enet_socket_send(s1, &bound2, tx, 3);

    enet_uint32 cond = ENET_SOCKET_WAIT_RECEIVE;
    int wait_rc = enet_socket_wait(s2, &cond, 100);

    ENetSocketSet rset;
    ENET_SOCKETSET_EMPTY(rset);
    ENET_SOCKETSET_ADD(rset, s1);
    ENET_SOCKETSET_ADD(rset, s2);
    ENetSocket max_fd = s1 > s2 ? s1 : s2;
    int sel_rc = enet_socketset_select(max_fd, &rset, NULL, 50);
    int s1_ready = ENET_SOCKETSET_CHECK(rset, s1) ? 1 : 0;
    int s2_ready = ENET_SOCKETSET_CHECK(rset, s2) ? 1 : 0;

    char rxA[10] = {0}, rxB[32] = {0};
    ENetBuffer rx[2] = { { rxA, 8 }, { rxB, sizeof(rxB) - 1 } };
    ENetAddress from;
    memset(&from, 0, sizeof(from));
    int recvd = enet_socket_receive(s2, &from, rx, 2);
    printf("SOCK_SG sent=%d wait_rc=%d wait_rx=%d sel=%d s1=%d s2=%d recvd=%d a=%s b=%s port_match=%d\n",
           sent, wait_rc, (cond & ENET_SOCKET_WAIT_RECEIVE) ? 1 : 0,
           sel_rc, s1_ready, s2_ready, recvd, rxA, rxB,
           from.port == bound1.port ? 1 : 0);

    enet_socket_destroy(s1);
    enet_socket_destroy(s2);

    /* 4. Real full ENet 1.3.18 Host-to-Host handshake + reliable & unreliable channels (12 channels, matching Doom2DF!) */
    ENetAddress srv_addr;
    enet_address_set_host_ip(&srv_addr, "127.0.0.1");
    srv_addr.port = 0;
    ENetHost *server = enet_host_create(&srv_addr, 8, 12, 0, 0);
    ENetHost *client = enet_host_create(NULL, 1, 12, 0, 0);
    if (!server || !client) {
        fprintf(stderr, "enet_host_create failed\n");
        return 5;
    }
    ENetAddress actual_srv;
    if (enet_socket_get_address(server->socket, &actual_srv) != 0) {
        fprintf(stderr, "server get_address failed\n");
        return 6;
    }

    ENetPeer *peer = enet_host_connect(client, &actual_srv, 12, 188);
    if (!peer) {
        fprintf(stderr, "enet_host_connect failed\n");
        return 7;
    }

    int srv_connected = 0, cli_connected = 0, srv_got_rel = 0, cli_got_unrel = 0, srv_disconnected = 0;
    char srv_rx_buf[64] = {0}, cli_rx_buf[64] = {0};
    ENetPeer *srv_peer = NULL;

    for (int step = 0; step < 200 && !srv_disconnected; step++) {
        ENetEvent ev;
        while (enet_host_service(server, &ev, 1) > 0) {
            if (ev.type == ENET_EVENT_TYPE_CONNECT) {
                srv_connected = 1;
                srv_peer = ev.peer;
            } else if (ev.type == ENET_EVENT_TYPE_RECEIVE) {
                if (ev.channelID == 1 && ev.packet->dataLength < sizeof(srv_rx_buf)) {
                    memcpy(srv_rx_buf, ev.packet->data, ev.packet->dataLength);
                    srv_rx_buf[ev.packet->dataLength] = '\0';
                    srv_got_rel = 1;
                    const char *reply = "PONG_UNRELIABLE_188";
                    ENetPacket *pkt = enet_packet_create(reply, strlen(reply), 0);
                    enet_peer_send(srv_peer, 2, pkt);
                }
                enet_packet_destroy(ev.packet);
            } else if (ev.type == ENET_EVENT_TYPE_DISCONNECT) {
                srv_disconnected = 1;
            }
        }
        while (enet_host_service(client, &ev, 1) > 0) {
            if (ev.type == ENET_EVENT_TYPE_CONNECT) {
                cli_connected = 1;
                const char *hello = "HELLO_RELIABLE_188";
                ENetPacket *pkt = enet_packet_create(hello, strlen(hello), ENET_PACKET_FLAG_RELIABLE);
                enet_peer_send(peer, 1, pkt);
            } else if (ev.type == ENET_EVENT_TYPE_RECEIVE) {
                if (ev.channelID == 2 && ev.packet->dataLength < sizeof(cli_rx_buf)) {
                    memcpy(cli_rx_buf, ev.packet->data, ev.packet->dataLength);
                    cli_rx_buf[ev.packet->dataLength] = '\0';
                    cli_got_unrel = 1;
                    enet_peer_disconnect(peer, 0);
                }
                enet_packet_destroy(ev.packet);
            }
        }
    }

    printf("ENET_FLOW srv_conn=%d cli_conn=%d rel=%d(%s) unrel=%d(%s) disc=%d\n",
           srv_connected, cli_connected, srv_got_rel, srv_rx_buf,
           cli_got_unrel, cli_rx_buf, srv_disconnected);

    enet_host_destroy(client);
    enet_host_destroy(server);
    enet_deinitialize();
    return (srv_connected && cli_connected && srv_got_rel && cli_got_unrel && srv_disconnected) ? 0 : 8;
}
