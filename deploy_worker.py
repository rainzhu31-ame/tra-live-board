#!/usr/bin/env python3
"""Deploy the 台鐵即時看板 API proxy to Cloudflare Workers (free tier).

Adapted from deploy_monopoly.py. No KV, no embedded assets: the frontend
lives on GitHub Pages and calls this Worker for live data (the upstreams
block direct browser calls). The Cloudflare token stays in Muse's secure
vault (custom.cloudflare-game-token) and is never written to disk here.
"""
import json
import os
import sys
import urllib.request
import uuid

sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import add_surrogate_to_request, read_json_response

API = "https://api.cloudflare.com/client/v4"
WORKER_NAME = "tra-live-board-api"
WORKER_JS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "worker.js")
FALLBACK_ACCOUNT_ID = "b46bd58557fde6a663067b623320fb4e"  # Zhu's account (scoped tokens may not list accounts)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise RuntimeError("redirect refused")


def call(method, path, body=None, content_type=None):
    data = None
    headers = {}
    if body is not None:
        if isinstance(body, (dict, list)):
            data = json.dumps(body).encode()
            headers["Content-Type"] = "application/json"
        else:
            data = body
            if content_type:
                headers["Content-Type"] = content_type
    req = urllib.request.Request(API + path, data=data, method=method, headers=headers)
    add_surrogate_to_request(req, "custom.cloudflare-game-token", allowed_hosts=["api.cloudflare.com"])
    try:
        with urllib.request.build_opener(NoRedirect()).open(req, timeout=120) as resp:
            return resp.status, read_json_response(resp)
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", "replace")
        try:
            return e.code, json.loads(raw)
        except Exception:
            return e.code, {"success": False, "errors": [{"message": raw[:500]}]}


def multipart(fields):
    boundary = "----muse" + uuid.uuid4().hex
    chunks = []
    for name, filename, content_type, data in fields:
        chunks.append(f"--{boundary}\r\n".encode())
        disp = f'Content-Disposition: form-data; name="{name}"'
        if filename:
            disp += f'; filename="{filename}"'
        chunks.append((disp + "\r\n").encode())
        chunks.append(f"Content-Type: {content_type}\r\n\r\n".encode())
        chunks.append(data if isinstance(data, bytes) else data.encode())
        chunks.append(b"\r\n")
    chunks.append(f"--{boundary}--\r\n".encode())
    return b"".join(chunks), f"multipart/form-data; boundary={boundary}"


def main():
    status, verify = call("GET", "/user/tokens/verify")
    if not verify.get("success"):
        print(json.dumps({"ok": False, "step": "verify", "status": status, "resp": verify}, ensure_ascii=False))
        return 1
    status, accounts = call("GET", "/accounts")
    if not accounts.get("success"):
        print(json.dumps({"ok": False, "step": "accounts", "status": status, "resp": accounts}, ensure_ascii=False))
        return 1
    account_id = accounts["result"][0]["id"] if accounts.get("result") else FALLBACK_ACCOUNT_ID

    with open(WORKER_JS, encoding="utf-8") as f:
        code = f.read()
    metadata = {"main_module": "worker.js", "compatibility_date": "2025-01-01",
                "keep_bindings": ["secret_text", "plain_text"]}
    body, ctype = multipart([
        ("metadata", None, "application/json", json.dumps(metadata)),
        ("worker.js", "worker.js", "application/javascript+module", code),
    ])
    status, uploaded = call("PUT", f"/accounts/{account_id}/workers/scripts/{WORKER_NAME}", body, ctype)
    if not uploaded.get("success"):
        print(json.dumps({"ok": False, "step": "worker_upload", "status": status, "resp": uploaded}, ensure_ascii=False))
        return 1

    status, sub = call("GET", f"/accounts/{account_id}/workers/subdomain")
    subdomain = (sub.get("result") or {}).get("subdomain") if sub.get("success") else None
    if not subdomain:
        print(json.dumps({"ok": False, "step": "subdomain", "status": status, "resp": sub}, ensure_ascii=False))
        return 1

    status, route = call("POST", f"/accounts/{account_id}/workers/scripts/{WORKER_NAME}/subdomain",
                         {"enabled": True, "previews_enabled": False})
    if not route.get("success"):
        print(json.dumps({"ok": False, "step": "route", "status": status, "resp": route}, ensure_ascii=False))
        return 1

    url = f"https://{WORKER_NAME}.{subdomain}.workers.dev"
    print(json.dumps({"ok": True, "url": url, "worker": WORKER_NAME,
                      "worker_bytes": len(code.encode())}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
