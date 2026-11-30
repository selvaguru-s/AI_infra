"""python -m sidecar: run the service (GUARD_MODE, GUARD_HOST, GUARD_PORT, GUARD_MAX_ITEMS, GUARD_MAX_CHARS)."""
import logging
import sys

import uvicorn

from .app import create_app
from .settings import SettingsError, from_env


def main() -> int:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    try:
        settings = from_env()
    except SettingsError as e:
        print(f"guard sidecar: {e}", file=sys.stderr)
        return 2
    logging.getLogger("guard").info("starting in %s mode on %s:%d", settings.mode, settings.host, settings.port)
    uvicorn.run(create_app(settings), host=settings.host, port=settings.port, log_level="warning", access_log=False)
    return 0


if __name__ == "__main__":
    sys.exit(main())
