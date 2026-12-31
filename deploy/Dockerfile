# Build the SvelteKit (adapter-node) server, then run it on Node 22 with ffmpeg
# + Intel VAAPI for iGPU transcoding.
#
#   * The app uses the built-in `node:sqlite` module (needs Node >= 22).
#   * package.json has no runtime `dependencies`, so adapter-node's `build/`
#     output is fully self-contained.
#   * The runtime stage is Debian (not Alpine) so we can ship the proven Intel
#     media driver (iHD) for hardware H.264/HEVC encode on the UHD 770 iGPU.
#
# Build context is the repo root (see compose `context: ..`). The database,
# poster cache, media library, and encoded-output dir live on host bind-mounts.

FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
RUN npm ci
COPY svelte.config.js vite.config.js ./
COPY src ./src
COPY static ./static
RUN npm run build

# Compressed copies are checked against the original with VMAF, which Debian's ffmpeg is
# built without. So they get their own, from the builds ffmpeg.org links to: pinned, and
# checked against its hash. Playback keeps Debian's, which goes with the Intel driver.
# (BtbN keeps month-end builds for two years. To renew it, pick a later one of those.)
FROM node:22-alpine AS ffmpeg
ADD --checksum=sha256:3bd3f0fbc19de29dc1ab395ca8539cd4f202d6a95be6a7ff7a8e2ddb966f92da \
  https://github.com/BtbN/FFmpeg-Builds/releases/download/autobuild-2026-11-30-12-45/ffmpeg-n8.1.3-1018-g945159fc5b-linux64-gpl-8.1.tar.xz /tmp/ffmpeg.tar.xz
# Alpine's own tar can't read this archive, so xz unpacks it.
RUN apk add --no-cache xz \
 && xz -dc /tmp/ffmpeg.tar.xz | tar -x -C /tmp ffmpeg-n8.1.3-1018-g945159fc5b-linux64-gpl-8.1/bin/ffmpeg \
 && mv /tmp/ffmpeg-*/bin/ffmpeg /usr/local/bin/ffmpeg-vmaf

# That ffmpeg can only read films on the Intel chip with a newer libva than Debian's, so it gets
# its own, away from the one playback uses.
FROM node:22-bookworm-slim AS libva
ADD --checksum=sha256:e3da2250654c8d52b3f59f8cb3f3d8e7fb1a2ee64378dbc400fbc5663de7edb8 \
  https://github.com/intel/libva/releases/download/2.22.0/libva-2.22.0.tar.bz2 /tmp/libva.tar.bz2
RUN apt-get update && apt-get install -y --no-install-recommends bzip2 gcc libc6-dev libdrm-dev meson pkg-config \
 && tar -xjf /tmp/libva.tar.bz2 -C /tmp && cd /tmp/libva-2.22.0 \
 && meson setup build --buildtype=release -Ddriverdir=/usr/lib/x86_64-linux-gnu/dri -Dwith_x11=no -Dwith_glx=no -Dwith_wayland=no \
 && ninja -C build && mkdir /opt/libva && cp -L build/va/libva.so.2 build/va/libva-drm.so.2 /opt/libva/

FROM node:22-bookworm-slim
WORKDIR /app
# ffmpeg + Intel VAAPI driver (iHD) for iGPU transcoding. non-free has the
# intel-media-va-driver (verified working for Raptor Lake / UHD 770). mesa-vulkan-drivers
# lets ffmpeg adapt HDR on the chip too, with libplacebo.
RUN printf 'deb http://deb.debian.org/debian bookworm main contrib non-free non-free-firmware\ndeb http://deb.debian.org/debian bookworm-updates main contrib non-free non-free-firmware\n' > /etc/apt/sources.list \
 && rm -f /etc/apt/sources.list.d/debian.sources \
 && apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg intel-media-va-driver-non-free mesa-vulkan-drivers \
 && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production
ENV LIBVA_DRIVER_NAME=iHD
# adapter-node reads these at runtime. HOST/PORT bind inside the container;
# ORIGIN tells SvelteKit its public URL (correct redirects + CSRF origin check).
ENV HOST=0.0.0.0 PORT=3000 ORIGIN=https://films.chrisj.uk
COPY --from=ffmpeg /usr/local/bin/ffmpeg-vmaf /opt/ffmpeg-vmaf
COPY --from=libva /opt/libva /opt/libva
RUN printf '#!/bin/sh\nLD_LIBRARY_PATH=/opt/libva exec /opt/ffmpeg-vmaf "$@"\n' > /usr/local/bin/ffmpeg-vmaf && chmod +x /usr/local/bin/ffmpeg-vmaf
ENV COMPRESS_FFMPEG=/usr/local/bin/ffmpeg-vmaf
COPY --from=build /app/build ./build
EXPOSE 3000
CMD ["node", "build"]
