# Lizard Crew's web app for phones (Web/pwa), as Lizard builds it from the Lizard Git copy of this
# repository (scripts/mirror-lizard-git.sh): build.sh puts the site together, Caddy serves it on $PORT.
FROM alpine:3.20 AS site
RUN apk add --no-cache bash coreutils findutils sed esbuild brotli
WORKDIR /repo
COPY Web Web
RUN RELEASE=1 Web/pwa/build.sh /site

FROM caddy:2-alpine
COPY Web/pwa/Caddyfile /etc/caddy/Caddyfile
COPY --from=site /site /srv
RUN mkdir -p /tmp/caddy-diag
EXPOSE 8080
