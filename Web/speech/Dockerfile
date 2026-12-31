# Deployed by hand as crew-speech on Lizard: cd Web/speech && lizard up -p crew-speech --port 8080
# The speech files Lizard Crew's dictation loads: TinyASR (Telegram, Apache-2.0) at one commit, its
# WebAssembly build, the voice detector and the 38 language packs. The app keeps each file it needs.
FROM alpine:3.20 AS get
ARG REV=c2e03f26442ab2e4b9e14c3919a85eede2f86d84
RUN apk add --no-cache curl tar && mkdir -p /srv/1 /x \
 && curl -fsSL --retry 5 https://github.com/dkaraush/tinyasr/archive/$REV.tar.gz | tar xz -C /x --strip-components=1 \
 && mv /x/models/* /x/web/tinyasr.wasm /x/web/tinyasr-relaxed.wasm /x/LICENSE /srv/1/ && rm -rf /x \
 && cd /srv/1 && sha256sum * > SHA256SUMS && ls -la
FROM caddy:2-alpine
COPY Caddyfile /etc/caddy/Caddyfile
COPY --from=get /srv /srv
EXPOSE 8080
