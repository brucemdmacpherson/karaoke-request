# Karaoke Creator TOOLS image: the optional companion
# container for Docker installs (Creator spec, Dec 7 2026).
# It carries the heavy Creator toolchain (yt-dlp, ffmpeg,
# tesseract, audio-separator/MDX, demucs with CPU torch,
# ~2 GB) so the app image never has to. Start it once with:
#   docker compose --profile creator-tools up -d
# The app finds it through KARAOKE_CREATOR_TOOLS_URL and
# speaks only its small HTTP API (tools/server.js); the app
# holds no Docker daemon access.
FROM node:24-bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        python3 python3-pip ffmpeg tesseract-ocr ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# CPU-only torch first (the default PyPI wheel drags in the
# CUDA stack), then the tools that depend on it.
RUN pip install --no-cache-dir --break-system-packages \
        --index-url https://download.pytorch.org/whl/cpu torch \
    && pip install --no-cache-dir --break-system-packages \
        yt-dlp audio-separator demucs

WORKDIR /tools
COPY server.js ./

EXPOSE 8077
CMD ["node", "server.js"]
