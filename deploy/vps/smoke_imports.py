"""Import every module of a package inside its image: a missing runtime dependency fails here, not on the first request."""
import importlib, pkgutil, sys, traceback
pkg = importlib.import_module(sys.argv[1])
extra = sys.argv[2:]
bad = {}
for m in pkgutil.walk_packages(pkg.__path__, pkg.__name__ + "."):
    if m.name.endswith((".__main__",)):
        continue
    try:
        importlib.import_module(m.name)
    except Exception as e:  # noqa: BLE001
        bad[m.name] = f"{type(e).__name__}: {e}"
for x in extra:
    try:
        importlib.import_module(x)
    except Exception as e:  # noqa: BLE001
        bad[x] = f"{type(e).__name__}: {e}"
for k, v in sorted(bad.items()):
    print(f"FAIL {k}: {v}")
print(f"{pkg.__name__}: {len(bad)} import failure(s)")
sys.exit(1 if bad else 0)
