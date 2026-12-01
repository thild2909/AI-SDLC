# Container hardening

Build minimal, pinned, non-root container images.

## Guidance
- Use digest-pinned base images and multi-stage builds.
- Run as non-root with a read-only filesystem where possible; drop capabilities.
- Scan the image and cite the result.
