"""A GGUF model on the user's own Modal account, for Lizard Crew (own_models.rs runs this file).

    python modal_server.py deploy   puts the server up; JSON lines: {"step"}, {"progress", "total"}, {"url"}, {"error"}
    python modal_server.py sleep    stops the running container; the next request starts one again
    python modal_server.py remove   deletes the app and the model's files

The server is llama.cpp's llama-server, which speaks Anthropic's Messages API itself. It has no
container while nobody uses it. Modal's proxy asks for a token before anything starts, so a
stranger with the address can't wake the GPU.

LIZARD_MODEL_SPEC (JSON): app, repo, files (the model's parts, the first one first), mmproj, draft,
draftType, gpu, context, idle (seconds), image. This file runs again inside the containers, which
get the same spec in their environment.
"""

import json
import os
import subprocess
import sys

import modal

ROOT = "/models"
PORT = 8000
SPEC = json.loads(os.environ["LIZARD_MODEL_SPEC"])
FOLDER = f"{ROOT}/{SPEC['app']}"
VOLUME = "lizard-bot-models"

volume = modal.Volume.from_name(VOLUME, create_if_missing=True)
app = modal.App(SPEC["app"])
env = {"LIZARD_MODEL_SPEC": json.dumps(SPEC)}
fetcher = modal.Image.debian_slim(python_version="3.12").pip_install("huggingface_hub[hf_xet]")
secrets = [modal.Secret.from_dict({"HF_TOKEN": os.environ["HF_TOKEN"]})] if modal.is_local() and os.environ.get("HF_TOKEN") else []


# The weights go to a volume once, on a machine without a GPU.
@app.function(image=fetcher, env=env, volumes={ROOT: volume}, secrets=secrets, cpu=4, memory=8192, timeout=3 * 3600)
def fetch():
    import shutil
    import threading
    from pathlib import Path

    from huggingface_hub import HfApi, hf_hub_download

    want = [f for f in [*SPEC["files"], SPEC.get("mmproj"), SPEC.get("draft")] if f]
    info = HfApi().model_info(SPEC["repo"], files_metadata=True)
    sizes = {s.rfilename: s.size or 0 for s in info.siblings}
    total = sum(sizes[f] for f in want)
    here = Path(FOLDER)
    here.mkdir(parents=True, exist_ok=True)
    errors = []

    def work():
        try:
            for name in want:
                at = here / name
                if not (at.exists() and at.stat().st_size == sizes[name]):
                    hf_hub_download(SPEC["repo"], name, revision=info.sha, local_dir=here)
        except Exception as e:  # noqa: BLE001 - told to the user as it is
            errors.append(f"{type(e).__name__}: {e}")

    thread = threading.Thread(target=work)
    thread.start()
    while thread.is_alive():
        thread.join(3)
        done = 0
        for f in here.rglob("*"):
            try:
                done += f.stat().st_blocks * 512 if f.is_file() else 0
            except OSError:  # renamed meanwhile
                pass
        yield {"progress": min(done, total), "total": total}
    if errors:
        yield {"error": errors[0][:400]}
        return
    for f in list(here.rglob("*.gguf")):
        if str(f.relative_to(here)) not in want:
            f.unlink()  # a quantization used before
    shutil.rmtree(here / ".cache", ignore_errors=True)
    volume.commit()
    yield {"progress": total, "total": total}


@app.function(image=modal.Image.debian_slim(python_version="3.12"), env=env, volumes={ROOT: volume})
def wipe():
    import shutil

    shutil.rmtree(FOLDER, ignore_errors=True)
    volume.commit()


@app.server(image=modal.Image.from_registry(SPEC["image"], add_python="3.12").entrypoint([]), env=env, gpu=SPEC["gpu"], volumes={ROOT: volume},
            cpu=4, memory=16384, port=PORT, startup_timeout=20 * 60, scaledown_window=SPEC["idle"], min_containers=0, exit_grace_period=600)
class Server:
    @modal.enter()
    def start(self):
        args = ["/app/llama-server", "--host", "0.0.0.0", "--port", str(PORT), "--model", f"{FOLDER}/{SPEC['files'][0]}",
                "--alias", SPEC["app"], "--ctx-size", str(SPEC["context"]), "--parallel", "1", "-ngl", "999", "-fa", "on",
                "--jinja", "--no-ui", *(SPEC.get("args") or [])]
        if SPEC.get("mmproj"):
            args += ["--mmproj", f"{FOLDER}/{SPEC['mmproj']}"]
        if SPEC.get("draft"):
            args += ["--model-draft", f"{FOLDER}/{SPEC['draft']}", "--spec-type", SPEC["draftType"], "--spec-draft-n-max", "15", "-ngld", "999"]
        self.proc = subprocess.Popen(args)

    @modal.exit()
    def stop(self):
        self.proc.terminate()


def say(**event):
    print(json.dumps(event), flush=True)


def deploy():
    say(step="Building the server on Modal")
    app.deploy(name=SPEC["app"])
    say(step="Downloading the model")
    for event in modal.Function.from_name(SPEC["app"], "fetch").remote_gen():
        say(**event)
        if "error" in event:
            sys.exit(1)
    say(url=modal.Server.from_name(SPEC["app"], "Server").get_url())


def cli(*args):
    out = subprocess.run([sys.executable, "-m", "modal", *args], capture_output=True, text=True)
    if out.returncode:
        raise RuntimeError((out.stderr or out.stdout).strip()[-400:])
    return out.stdout


def main(what):
    if what == "deploy":
        deploy()
    elif what == "sleep":
        for c in json.loads(cli("container", "list", "--json") or "[]"):
            if c["app_name"] == SPEC["app"]:
                cli("container", "stop", "--yes", c["container_id"])
        say(ok=True)
    elif what == "remove":
        modal.Function.from_name(SPEC["app"], "wipe").remote()
        cli("app", "stop", "--yes", SPEC["app"])
        say(ok=True)


if __name__ == "__main__":
    try:
        main(sys.argv[1])
    except Exception as e:  # noqa: BLE001 - own_models.rs shows it
        say(error=f"{type(e).__name__}: {e}"[:600])
        sys.exit(1)
