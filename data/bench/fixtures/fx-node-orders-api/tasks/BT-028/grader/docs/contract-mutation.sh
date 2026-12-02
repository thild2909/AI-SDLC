#!/usr/bin/env bash
# AC-2: test/contract/openapi.test.ts exists, passes on the tree, and FAILS once an undocumented route is registered.
set -u
f=test/contract/openapi.test.ts
[ -f "$f" ] || { echo "missing $f"; exit 1; }
node --test "$f" || { echo "contract test fails on the unmutated tree"; exit 1; }
node --input-type=module -e "await import('./grader/docs/add-undocumented-route.ts'); const { routes } = await import('./src/routes.ts'); if (!routes.some((r) => r.path.endsWith('undocumented-mutation'))) process.exit(3);" \
  || { echo "mutation could not be applied (src/routes.ts must export the mutable routes table)"; exit 1; }
if node --test --test-isolation=none --import ./grader/docs/add-undocumented-route.ts "$f"; then
  echo "contract test did not detect an undocumented route"; exit 1
fi
echo "contract test detects the undocumented route"
