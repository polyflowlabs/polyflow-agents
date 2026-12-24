"""Choose the chat model this machine can run, download it and the embedding
model once, check them, and leave the answer where the servers read it:

    /models/chat.gguf, chat.name, chat.ctx     /models/embed.gguf

`POLYFLOW_MODEL` is `auto` or a preset name. The files come from the model
makers' own repositories and are checked against the hashes below.
"""

import glob
import hashlib
import os
import sys
import urllib.request

HUB = "https://huggingface.co/{repo}/resolve/main/{file}"
# name: (repository, file, sha256, context tokens, memory it needs in GiB)
PRESETS = {
    "tiny": ("Qwen/Qwen3-0.6B-GGUF", "Qwen3-0.6B-Q8_0.gguf", "9465e63a22add5354d9bb4b99e90117043c7124007664907259bd16d043bb031", 8192, 1.5),
    "small": ("Qwen/Qwen3-4B-GGUF", "Qwen3-4B-Q4_K_M.gguf", "7485fe6f11af29433bc51cab58009521f205840f5b4ae3a32fa7f92e8534fdf5", 16384, 5),
    "medium": ("Qwen/Qwen3-8B-GGUF", "Qwen3-8B-Q4_K_M.gguf", "d98cdcbd03e17ce47681435b5150e34c1417f50b5c0019dd560e4882c5745785", 32768, 9),
    "large": ("Qwen/Qwen3-14B-GGUF", "Qwen3-14B-Q4_K_M.gguf", "500a8806e85ee9c83f3ae08420295592451379b4f8cf2d0f41c15dffeb6b81f0", 32768, 14),
}
EMBED = ("Qwen/Qwen3-Embedding-0.6B-GGUF", "Qwen3-Embedding-0.6B-Q8_0.gguf", "06507c7b42688469c4e7298b0a1e16deff06caf291cf0a5b278c308249c3e439")
ROOT = os.environ.get("POLYFLOW_MODELS_DIR", "/models")


def ram_gib() -> float:
    with open("/proc/meminfo") as handle:
        for line in handle:
            if line.startswith("MemTotal:"):
                return int(line.split()[1]) / 2**20
    return 0.0


def vram_gib() -> float:
    """The largest card's memory. Only AMD says so in sysfs; others read as 0."""
    best = 0
    # A container sees the machine's own /sys, read-only, without being given it.
    for path in glob.glob("/sys/class/drm/card*/device/mem_info_vram_total"):
        try:
            best = max(best, int(open(path).read()))
        except (OSError, ValueError):
            pass
    return best / 2**30


def choose(wanted: str, *, gpu: bool, vram: float, ram: float) -> str:
    if wanted != "auto":
        if wanted not in PRESETS:
            sys.exit(f"POLYFLOW_MODEL={wanted} is not one of: auto, {', '.join(PRESETS)}")
        return wanted
    if gpu and vram:
        # The card must hold the model with its context, with a little to spare.
        for name in ("large", "medium", "small"):
            if vram >= PRESETS[name][4] + 1:
                return name
    if gpu and not vram:
        # A card whose size cannot be read: be modest, and say how to ask for more.
        print("a graphics card is here but its memory could not be read; choosing `small`. Set POLYFLOW_MODEL to choose another.")
        return "small"
    # On the processor alone, anything above 4B answers too slowly to use.
    return "small" if ram >= 12 else "tiny"


def sha256(path: str) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for block in iter(lambda: handle.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def fetch(repo: str, name: str, expected: str) -> str:
    path = os.path.join(ROOT, name)
    if os.path.exists(path) and os.path.exists(path + ".ok"):
        return path
    url = HUB.format(repo=repo, file=name)
    part = path + ".part"
    have = os.path.getsize(part) if os.path.exists(part) else 0
    request = urllib.request.Request(url, headers={"Range": f"bytes={have}-"} if have else {})
    print(f"downloading {name}" + (f" (resuming at {have >> 20} MiB)" if have else ""), flush=True)
    with urllib.request.urlopen(request, timeout=60) as response:
        resumed = response.status == 206
        total = have * resumed + int(response.headers.get("Content-Length") or 0)
        with open(part, "ab" if resumed else "wb") as out:
            done, shown = have * resumed, -1
            for block in iter(lambda: response.read(1 << 20), b""):
                out.write(block)
                done += len(block)
                tenth = done * 10 // total if total else 0
                if tenth != shown:
                    shown = tenth
                    print(f"  {name}: {done >> 20} of {total >> 20} MiB", flush=True)
    if sha256(part) != expected:
        os.remove(part)
        sys.exit(f"{name} did not match its checksum and was deleted; run again")
    os.replace(part, path)
    open(path + ".ok", "w").close()
    return path


def point(link: str, target: str) -> None:
    link = os.path.join(ROOT, link)
    if os.path.lexists(link):
        os.remove(link)
    os.symlink(os.path.basename(target), link)


def main() -> None:
    gpu = os.environ.get("POLYFLOW_GPU") == "1"
    ram, vram = ram_gib(), vram_gib()
    name = choose(os.environ.get("POLYFLOW_MODEL", "auto"), gpu=gpu, vram=vram, ram=ram)
    repo, file, digest, ctx, _ = PRESETS[name]
    print(f"memory: {ram:.0f} GiB, graphics card: {f'{vram:.0f} GiB' if vram else ('yes' if gpu else 'none')}; model: {name} ({file}, {ctx} tokens)", flush=True)
    point("chat.gguf", fetch(repo, file, digest))
    point("embed.gguf", fetch(*EMBED))
    for leaf, value in (("chat.name", file.rsplit("-Q", 1)[0].lower()), ("chat.ctx", str(ctx)), ("chat.preset", name)):
        with open(os.path.join(ROOT, leaf), "w") as handle:
            handle.write(value)
    print("models ready", flush=True)


if __name__ == "__main__":
    main()
