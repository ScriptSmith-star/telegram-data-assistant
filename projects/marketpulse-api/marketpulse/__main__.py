from __future__ import annotations

import uvicorn

from marketpulse.app import create_app
from marketpulse.config import Settings


def main() -> None:
    settings = Settings()
    app = create_app(settings)
    uvicorn.run(
        app,
        host=settings.host,
        port=settings.port,
        log_level=settings.log_level.lower(),
        proxy_headers=settings.trust_proxy_headers,
        forwarded_allow_ips=settings.trusted_proxy_hosts if settings.trust_proxy_headers else "",
    )


if __name__ == "__main__":
    main()
