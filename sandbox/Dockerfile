# The base image for a task's container: Node, git, ripgrep and pi. A project adds its toolchain in .enki-pi/sandbox.Dockerfile (FROM enki-sandbox).
FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends git ripgrep ca-certificates && rm -rf /var/lib/apt/lists/*
ARG PI_VERSION
RUN npm install -g @earendil-works/pi-coding-agent@${PI_VERSION}
