import json
import os
import tempfile


def ex(q="How do I reset my password?", a="Use the reset link on the sign-in page.", system=None):
    msgs = ([{"role": "system", "content": system}] if system else []) + [{"role": "user", "content": q}, {"role": "assistant", "content": a}]
    return {"messages": msgs}


def write(lines, name="data.jsonl", directory=None):
    d = directory or tempfile.mkdtemp(prefix="trainkit-")
    path = os.path.join(d, name)
    with open(path, "w", encoding="utf-8") as fh:
        for line in lines:
            fh.write((line if isinstance(line, str) else json.dumps(line)) + "\n")
    return path
