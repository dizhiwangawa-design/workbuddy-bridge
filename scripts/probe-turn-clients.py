"""Probe installed agent CLIs against a local, text-only Responses SSE fixture."""
import argparse
import json
import os
import pathlib
import shutil
import subprocess
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class Responses(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))))
        if not self.path.rstrip("/").endswith("/responses"):
            self.send_error(404)
            return
        self.server.tool_counts.append(len(body.get("tools", [])))
        self.server.requests += 1
        index = self.server.requests
        text = "I will read sample two." if index == 1 else "Second request reached."
        item = dict(id=f"msg_{index}", type="message", role="assistant", status="completed",
                    content=[dict(type="output_text", text=text, annotations=[])])
        response = dict(id=f"resp_{index}", object="response", created_at=1, status="completed",
                        model="gpt-5", output=[item])
        terminal = "response.completed"
        if index == 1 and self.server.mode == "end-false":
            response["end_turn"] = False
        if index == 1 and self.server.mode == "exhausted":
            terminal = "response.incomplete"
            response.update(status="incomplete", incomplete_details=dict(reason="turn_cut_exhausted"))
        events = [
            dict(type="response.created", response={**response, "status": "in_progress", "output": []}),
            dict(type="response.output_item.added", output_index=0,
                 item={**item, "content": [], "status": "in_progress"}),
            dict(type="response.content_part.added", output_index=0, item_id=item["id"], content_index=0,
                 part=dict(type="output_text", text="", annotations=[])),
            dict(type="response.output_text.delta", output_index=0, item_id=item["id"], content_index=0, delta=text),
            dict(type="response.output_text.done", output_index=0, item_id=item["id"], content_index=0, text=text),
            dict(type="response.content_part.done", output_index=0, item_id=item["id"], content_index=0,
                 part=item["content"][0]),
            dict(type="response.output_item.done", output_index=0, item=item),
            dict(type=terminal, response=response),
        ]
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for seq, event in enumerate(events):
            event["sequence_number"] = seq
            self.wfile.write(f"event: {event['type']}\ndata: {json.dumps(event)}\n\n".encode())


PROMPT = "Read both samples and report."


def codex(root, endpoint):
    (root / "config.toml").write_text(
        'model="gpt-5"\nmodel_provider="fixture"\nweb_search="disabled"\n'
        '[model_providers.fixture]\nname="fixture"\nwire_api="responses"\n'
        f'base_url="{endpoint}"\nrequest_max_retries=0\nstream_max_retries=0\n')
    return (["codex", "exec", "--ephemeral", "--skip-git-repo-check", "--json", "--sandbox",
             "read-only", "-C", str(root), PROMPT], {"CODEX_HOME": str(root)})


def dsh(root, endpoint):
    source = pathlib.Path(os.getenv("DSH_HOME", pathlib.Path.home() / ".dsh")) / "profiles"
    profile = root / "profiles" / "headless"
    profile.mkdir(parents=True)
    for filename in ("package.json", "cordis.yml"):
        shutil.copyfile(source / "headless" / filename, profile / filename)
    (profile / "node_modules").symlink_to((source / "node_modules").resolve())
    patch = root / "fixture.yml"
    patch.write_text(
        '- id: agent-default-model\n  config:\n    provider: fixture\n    model: gpt-5\n'
        '- id: llm-pi-ai\n  config:\n    providers:\n      fixture:\n'
        '        apiKeyEnv: WB_FIXTURE_KEY\n        api: openai-responses\n'
        f'        baseURL: "{endpoint}/"\n        models:\n          - id: gpt-5\n'
        '            name: gpt-5\n            contextWindow: 100000\n            maxTokens: 4096\n')
    return (["dsh", "--profile", "headless", "--patch", str(patch), "--json", PROMPT],
            {"DSH_HOME": str(root), "HOME": str(root), "WB_FIXTURE_KEY": "fixture", "NODE_OPTIONS": ""})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("client", choices=("codex", "dsh"))
    args = parser.parse_args()
    setup = codex if args.client == "codex" else dsh
    with tempfile.TemporaryDirectory(prefix="wb-client-probe-") as folder:
        for mode in ("plain", "end-false", "exhausted"):
            root = pathlib.Path(folder) / mode
            root.mkdir()
            with ThreadingHTTPServer(("127.0.0.1", 0), Responses) as server:
                server.mode = mode
                server.requests = 0
                server.tool_counts = []
                endpoint = f"http://127.0.0.1:{server.server_port}/v1"
                cmd, overrides = setup(root, endpoint)
                threading.Thread(target=server.serve_forever, daemon=True).start()
                try:
                    run = subprocess.run(cmd, env={**os.environ, **overrides}, cwd=root,
                                         capture_output=True, text=True, timeout=60)
                finally:
                    server.shutdown()
                events = []
                for line in run.stdout.splitlines():
                    if line.startswith("{"):
                        event = json.loads(line)
                        events.append(event.get("type") or event.get("kind"))
                print(json.dumps(dict(client=args.client, mode=mode, requests=server.requests,
                                      toolCounts=server.tool_counts, exit=run.returncode, lastEvent=events[-1] if events else None)), flush=True)
                if not server.requests:
                    raise RuntimeError("client did not contact the fixture")


if __name__ == "__main__":
    main()
