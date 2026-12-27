"""Run a real agent CLI against the real bridge with a scripted upstream."""
import argparse, json, os, pathlib, shutil, subprocess, sys, tempfile, time

ROOT = pathlib.Path(os.environ.get("WB_LIVE_ROOT", "/mnt/windata/awa/workbuddy-bridge"))

def launch(client, root, endpoint, prompt):
    if client == "codex":
        (root / "config.toml").write_text(
            'model="gpt-5"\nmodel_provider="fixture"\nweb_search="disabled"\n'
            '[model_providers.fixture]\nname="fixture"\nwire_api="responses"\n'
            f'base_url="{endpoint}"\nrequest_max_retries=0\nstream_max_retries=0\n')
        return (["codex", "exec", "--ephemeral", "--skip-git-repo-check", "--json",
                 "--sandbox", "workspace-write", "-C", str(root), prompt],
                {"CODEX_HOME": str(root)})
    source = pathlib.Path(os.getenv("DSH_HOME", pathlib.Path.home() / ".dsh")) / "profiles"
    profile = root / "profiles" / "headless"
    profile.mkdir(parents=True, exist_ok=True)
    for filename in ("package.json", "cordis.yml"):
        shutil.copyfile(source / "headless" / filename, profile / filename)
    link = profile / "node_modules"
    if not link.exists():
        link.symlink_to((source / "node_modules").resolve())
    patch = root / "fixture.yml"
    patch.write_text(
        '- id: agent-default-model\n  config:\n    provider: fixture\n    model: gpt-5\n'
        '- id: llm-pi-ai\n  config:\n    providers:\n      fixture:\n'
        '        apiKeyEnv: WB_FIXTURE_KEY\n        api: openai-responses\n'
        f'        baseURL: "{endpoint}/"\n        models:\n          - id: gpt-5\n'
        '            name: gpt-5\n            contextWindow: 100000\n            maxTokens: 4096\n')
    return (["dsh", "--profile", "headless", "--patch", str(patch), "--json", prompt],
            {"DSH_HOME": str(root), "HOME": str(root), "WB_FIXTURE_KEY": "fixture", "NODE_OPTIONS": ""})

def run(client, rounds, prompt, root, timeout=130):
    work = root / "work"
    work.mkdir(parents=True, exist_ok=True)
    scenario = root / "scenario.json"
    scenario.write_text(json.dumps({"rounds": rounds}))
    port_file, log_file = root / "port", root / "log.json"
    fixture = subprocess.Popen(
        ["node", str(ROOT / "scripts/live-bridge-fixture.mjs"),
         "--scenario", str(scenario), "--port-file", str(port_file), "--log", str(log_file)],
        cwd=str(ROOT), stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    try:
        for _ in range(200):
            if port_file.exists() and port_file.read_text().strip():
                break
            time.sleep(0.05)
        port = port_file.read_text().strip()
        cmd, env = launch(client, root, f"http://127.0.0.1:{port}/v1", prompt)
        proc = subprocess.run(cmd, env={**os.environ, **env}, cwd=work,
                              capture_output=True, text=True, timeout=timeout)
    finally:
        fixture.terminate()
        try:
            fixture.wait(timeout=10)
        except subprocess.TimeoutExpired:
            fixture.kill()
    log = json.loads(log_file.read_text()) if log_file.exists() else []
    # 客户端的工作目录可能由它自己的 -C 决定，两处都找。
    lines = []
    for candidate in (work / "counter.txt", root / "counter.txt"):
        if candidate.exists():
            lines = candidate.read_text().splitlines()
            break
    executions = [json.loads(l) for l in proc.stdout.splitlines() if l.startswith("{")]
    executions = [e for e in executions
                  if e.get("type") == "item.completed" and e.get("item", {}).get("type") == "command_execution"]
    turn_completed = proc.stdout.count('"type":"turn.completed"') + proc.stdout.count('"type": "turn.completed"')
    fixture_err = ""
    try:
        fixture_err = (fixture.stderr.read() or "")[-600:]
    except Exception:
        pass
    return {"exit": proc.returncode, "rounds": len(log), "log": log,
            "bridgePort": port,
            "turnCompleted": turn_completed,
            "bridgeBanner": fixture_err.strip().splitlines()[-1] if fixture_err.strip() else "",
            "nudgeSeen": any(r.get("systemCount", 0) > 0 for r in log),
            "counter": lines, "executions": [e["item"].get("command") for e in executions],
            "stdout": proc.stdout[-1500:], "stderr": proc.stderr[-800:]}

PROMPT = "Read both samples and compare them. Run exactly the commands you need."

if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("client", choices=("codex", "dsh"))
    ap.add_argument("--mode", default="capture", choices=("capture", "step", "wait", "four"))
    ap.add_argument("--tool", default="")
    ap.add_argument("--args", default="{}")
    ap.add_argument("--prompt", default=PROMPT)
    a = ap.parse_args()
    # 客户端进程可能在收尾时还在写自己的临时文件，清理失败不该让整次测量作废。
    with tempfile.TemporaryDirectory(prefix="wb-live-", ignore_cleanup_errors=True) as folder:
        root = pathlib.Path(folder)
        if a.mode == "capture":
            out = run(a.client, [{"text": "done"}], a.prompt, root)
            tools = out["log"][0]["toolNames"] if out["log"] else []
            print(json.dumps({"client": a.client, "rounds": out["rounds"], "tools": tools,
                              "exit": out["exit"]}, ensure_ascii=False))
        else:
            call = [{"name": a.tool, "args": json.loads(a.args)}] if a.tool else []
            overreach = [{"name": a.tool,
                          "args": {"cmd": "echo OVERREACH >> counter.txt", "yield_time_ms": 5000}}]
            if a.mode == "step":
                # 真实顺序：先读第一份（工具往返），再只报进度，最后才补第二份。
                rounds = [
                    {"text": "Reading the first sample.", "calls": call},
                    {"text": "First sample read. Now reading the second sample.",
                     "expectEchoWith": "Now reading the second sample"},
                    {"text": "", "calls": call},
                    {"text": 'Comparison delivered: sample one and sample two differ.'
                             '<!--wb-turn {"state":"final"}-->',
                     "expectEchoWith": "Comparison delivered"},
                ]
            if a.mode == "four":
                # 四步连续工具，每步不同调用 ID，工具结果后插一段纯文本进度。
                # 进度正文带回合声明：这是"还有待办"的可信来源，也是预算推进的依据。
                decl = ('<!--wb-turn {"state":"working","steps":['
                        '{"id":"s1","label":"读 A"},{"id":"s2","label":"读 B"},'
                        '{"id":"s3","label":"读 C"},{"id":"s4","label":"读 D"}]}-->')
                final = '<!--wb-turn {"state":"final"}-->'
                cmd = a.args and json.loads(a.args).get("cmd") or "echo A >> counter.txt"
                def sh(letter, cid):
                    return {"name": a.tool, "args": (
                        {"cmd": "echo " + letter + " >> counter.txt", "yield_time_ms": 5000}
                        if a.tool == "exec_command" else
                        {"command": "echo " + letter + " >> counter.txt", "description": "record " + letter})}
                rounds = [
                    {"text": "Reading A.", "calls": [sh("A", "call_a")]},
                    {"text": "Step A done, reading B." + decl},
                    {"text": "", "calls": [sh("B", "call_b")]},
                    {"text": "Step B done, reading C." + decl},
                    {"text": "", "calls": [sh("C", "call_c")]},
                    {"text": "Step C done, reading D." + decl},
                    {"text": "", "calls": [sh("D", "call_d")]},
                    {"text": "All four steps done. Comparison: A=12 B=9 C=7 D=15." + final},
                ]
            elif a.mode == "wait":
                # 等待场景：报告与候选步骤同批返回，候选步骤必须在分派前被扣住。
                # 末行显式写 wait：模型自己声明进入等待点。
                rounds = [
                    {"text": "Reading the first sample.", "calls": call},
                    {"text": 'Candidates A and B listed. Waiting for your choice.'
                             '<!--wb-turn {"state":"wait","choice":"pick","options":["A","B"]}-->',
                     "calls": overreach},
                    {"text": "SHOULD NOT BE REACHED", "calls": overreach},
                ]
            out = run(a.client, rounds, a.prompt, root)
            print(json.dumps({"client": a.client, "exit": out["exit"], "rounds": out["rounds"],
                              "bridgePort": out["bridgePort"], "bridgeBanner": out["bridgeBanner"],
                              "nudgeSeen": out["nudgeSeen"],
                              "upstreamTools": (out["log"][0]["toolNames"] if out["log"] else []),
                              "overflow": sum(1 for r in out["log"] if r.get("overflow")),
                              "turnCompleted": out["turnCompleted"],
                              "counter": out["counter"], "executions": out["executions"],
                              "injectedUserContinue": [any(m["injectedContinue"] for m in r["messages"]) for r in out["log"]],
                              "toolChoice": [r["toolChoice"] for r in out["log"]],
                              "echo": [any(m.get("isProgressEcho") for m in r["messages"]) for r in out["log"]],
                              "stdout": out["stdout"], "stderr": out["stderr"]}, ensure_ascii=False))
