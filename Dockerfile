# Self-hosted image: the static app plus the small Rust server that caches
# Overpass/Nominatim, holds the shared game and stores presets (see server/).

# Build: static musl binary. Tests run here too, so a regression cannot ship.
FROM rust:1-alpine AS build
RUN apk add --no-cache musl-dev
WORKDIR /src
COPY server/Cargo.toml server/Cargo.lock ./
COPY server/src ./src
COPY server/tests ./tests
# CARGO_BUILD_JOBS: keep the build from pinning every core of a small home server
ARG CARGO_BUILD_JOBS=4
RUN cargo test --release --locked -- --test-threads=4 \
 && cargo build --release --locked \
 && cp target/release/hideandseek-server /hideandseek-server \
 && mkdir /data-skel

# Run: nothing but the binary and the site. No shell, no libc, no package manager.
FROM scratch
COPY --from=build /hideandseek-server /hideandseek-server
# Only what the browser needs – no sources, tests or repository metadata
COPY index.html style.css og-preview.png /public/
COPY js /public/js
COPY langs /public/langs
COPY deploy/robots.txt /public/robots.txt
# Writable data directory for the unprivileged user, also without a bind mount
COPY --from=build --chown=99:100 /data-skel /data

ENV BIND=0.0.0.0:8080 \
    DATA_DIR=/data \
    STATIC_DIR=/public
# 99:100 = nobody:users, the owner of Unraid shares
USER 99:100
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 CMD ["/hideandseek-server", "--health"]
ENTRYPOINT ["/hideandseek-server"]
