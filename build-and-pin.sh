#!/usr/bin/env bash
set -euo pipefail

WEB_IMAGE="dennysubke/pages"
VERSION="$(awk -F '"' '/"version":/ {print $4; exit}' package.json)"
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
COMPOSE_FILE="${1:-../umbrel/denny-pages/docker-compose.yml}"
BUILDER="pages-builder"

for required in "$COMPOSE_FILE" Dockerfile server.mjs site-sockets.mjs; do
  if [[ ! -e "$required" ]]; then
    echo "Required file not found: $required" >&2
    exit 1
  fi
done

if ! docker buildx inspect "$BUILDER" >/dev/null 2>&1; then
  docker buildx create --name "$BUILDER" --driver docker-container --use
else
  docker buildx use "$BUILDER"
fi

docker buildx inspect --bootstrap

build_image() {
  local image="$1"
  local dockerfile="$2"

  echo
  echo "Building ${image}:${VERSION} from ${dockerfile} without cache..."
  docker buildx build \
    --builder "$BUILDER" \
    --platform linux/amd64,linux/arm64 \
    --file "$dockerfile" \
    --no-cache \
    --pull \
    --progress=plain \
    --tag "$image:$VERSION" \
    --tag "$image:latest" \
    --push \
    .
}

read_digest() {
  local image="$1"

  # Consume the complete Buildx output. Using `head` here causes Docker Desktop
  # on Git Bash to report a broken stdout pipe after an otherwise successful push.
  docker buildx imagetools inspect "$image:$VERSION" 2>/dev/null |
    awk '$1 == "Digest:" && !found { print $2; found = 1 }'
}

pin_image() {
  local image="$1"
  local digest="$2"
  sed -i -E \
    "s#^([[:space:]]*)image: (ghcr.io/)?${image}:[0-9.]+(@sha256:[0-9a-f]+)?#\\1image: ${image}:${VERSION}@${digest}#" \
    "$COMPOSE_FILE"

  if ! grep -qF "image: ${image}:${VERSION}@${digest}" "$COMPOSE_FILE"; then
    echo "Could not update ${image} in ${COMPOSE_FILE}" >&2
    exit 1
  fi
}

build_image "$WEB_IMAGE" "Dockerfile"

# The unchanged Tor sidecar stays pinned to its verified release.
WEB_DIGEST="$(read_digest "$WEB_IMAGE")"
if [[ ! "$WEB_DIGEST" =~ ^sha256:[0-9a-f]{64}$ ]]; then
  echo "Could not determine the multiarch digest." >&2
  exit 1
fi
pin_image "$WEB_IMAGE" "$WEB_DIGEST"
echo "Pinned $WEB_IMAGE:$VERSION@$WEB_DIGEST in $COMPOSE_FILE"
