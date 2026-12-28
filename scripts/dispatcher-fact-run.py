"""One scheduled run using Google Application Default Credentials."""
import os
import sys
from pathlib import Path

import google.auth
from google.auth.transport.requests import Request


def main():
    if len(sys.argv) != 2:
        raise SystemExit("Expected a private monthly configuration path")
    credentials, _ = google.auth.default(
        scopes=["https://www.googleapis.com/auth/spreadsheets"]
    )
    credentials.refresh(Request())
    script = Path(__file__).resolve().with_name("dispatcher-fact.mjs")
    os.execvpe("node", ["node", str(script), sys.argv[1]],
               dict(os.environ, SHEETS_ACCESS_TOKEN=credentials.token))


if __name__ == "__main__":
    try:
        main()
    except Exception:
        raise SystemExit("Check Google credentials and runtime") from None
