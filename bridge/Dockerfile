FROM rust:1.88-slim AS builder
WORKDIR /usr/src/d2df-bridge
COPY Cargo.toml Cargo.lock ./
COPY src ./src
RUN cargo build --release --features webtransport --locked

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd -r -g 10001 bridge \
    && useradd -r -u 10001 -g bridge -s /usr/sbin/nologin bridge
COPY --from=builder /usr/src/d2df-bridge/target/release/d2df-bridge /usr/local/bin/d2df-bridge
USER 10001:10001
EXPOSE 8788/tcp 8789/udp 25700-25799/udp
ENTRYPOINT ["/usr/local/bin/d2df-bridge"]
