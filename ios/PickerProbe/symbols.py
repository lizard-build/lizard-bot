# Names for the frames of a crash report: symbols.py <file.ips>
import json, subprocess, sys, collections
t = open(sys.argv[1]).read(); d = json.loads(t[t.index("\n") + 1:])
im = d["usedImages"]; fr = d["threads"][d.get("faultingThread", 0)]["frames"]
by = collections.defaultdict(set)
for f in fr: by[f["imageIndex"]].add(f["imageOffset"])
name = {}
for i, offs in by.items():
    offs = sorted(offs); g = im[i]; path = g.get("path", "").replace("/Users/USER", __import__("os").path.expanduser("~"))
    try: out = subprocess.run(["atos", "-arch", "arm64", "-o", path, "-l", hex(g["base"]), *[hex(g["base"] + o) for o in offs]], capture_output=True, text=True, timeout=120).stdout.splitlines()
    except Exception as e: out = []
    for k, o in enumerate(offs): name[i, o] = (out[k] if k < len(out) else "?")
print("FRAMES", len(fr))
for n, f in enumerate(fr):
    if n < 110 or n > len(fr) - 70: print("FR", n, im[f["imageIndex"]].get("name"), (f.get("symbol") or name[f["imageIndex"], f["imageOffset"]])[:170])
