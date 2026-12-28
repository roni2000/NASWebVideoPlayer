#!/bin/bash
set -e

VERSION=$(grep "Version=" properties.ini | cut -d'=' -f2)
IMAGE="vid-player:${VERSION}"

rm -f ./vid-player-amd64*.tar ./vid-player-arm64*.tar

docker buildx create --use --name vid-player-builder 2>/dev/null || docker buildx use vid-player-builder

# amd64 = Intel/AMD NAS (DS220+), arm64 = ARM NAS (DS220j)
for ARCH in amd64 arm64; do
  TARFILE="vid-player-${ARCH}-${VERSION#v}.tar"
  echo "Building ${IMAGE} for linux/${ARCH}..."
  docker buildx build --platform "linux/${ARCH}" -t "${IMAGE}" --output "type=docker,dest=${TARFILE}" .
  echo "Done: ${TARFILE}"
done
