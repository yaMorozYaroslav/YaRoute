#!/usr/bin/env python3
"""Poll the Dev bridge for the fixed, read-only hostname job."""
import json
import os
import subprocess
import time
import urllib.error
import urllib.request


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def main():
    origin = "https://dev-nest-nyx-0df80c227630.herokuapp.com"
    token = os.environ["NYX_DOT_WORKER_TOKEN"]
    opener = urllib.request.build_opener(NoRedirect())

    def request(endpoint, body):
        req = urllib.request.Request(
            f"{origin}/dot-worker/{endpoint}",
            data=json.dumps(body).encode(),
            headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
            method="POST",
        )
        with opener.open(req, timeout=10) as response:
            return json.loads(response.read(4096))

    while True:
        try:
            job = request("next", {})["job"]
            if job and job["operation"] == "hostname":
                result = subprocess.run(
                    ["/usr/bin/hostname"], capture_output=True, text=True, timeout=5, check=True
                )
                request("complete", {
                    "id": job["id"], "hostname": result.stdout.strip(), "exitCode": result.returncode
                })
        except (OSError, ValueError, KeyError, subprocess.SubprocessError) as error:
            print(f"Dot bridge request failed ({type(error).__name__})", flush=True)
        time.sleep(15)


if __name__ == "__main__":
    main()
