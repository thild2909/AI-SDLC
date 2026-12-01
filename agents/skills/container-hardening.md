# Container hardening
<!-- msn:skill version=1.0.0 keywords="docker, container, image" paths="**/Dockerfile*, **/*.dockerfile, **/docker-compose*.yml" -->

Build minimal, pinned, non-root container images.

## Guidance
- Use digest-pinned base images and multi-stage builds.
- Run as non-root with a read-only filesystem where possible; drop capabilities.
- Scan the image and cite the result.
