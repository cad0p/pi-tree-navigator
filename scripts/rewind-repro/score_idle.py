#!/usr/bin/env python3
"""Score an idle-rewind repro run (#153).

Prints, from the first idle message on: whether the model rewound (and to
which anchor), the branch summary's Next Steps, the done message's last line,
and the assistant text that follows, with the serving provider/model.
"""

import json
import sys


def text_of(message):
    content = message.get("content")
    if isinstance(content, str):
        return content
    return "\n".join(
        part.get("text", "") for part in content or [] if part.get("type") == "text"
    )


def main(path):
    entries = [json.loads(line) for line in open(path) if line.strip()]
    start = next(
        (
            i
            for i, e in enumerate(entries)
            if e.get("type") == "custom_message"
            and e.get("customType") == "navigate-tree-idle-rewind"
        ),
        None,
    )
    if start is None:
        print(json.dumps({"idleMessage": False}))
        return
    out = {"idleMessage": True, "rewound": False, "after": []}
    for e in entries[start + 1 :]:
        if e.get("type") == "custom_message" and e.get("customType") == "navigate-tree-rewind":
            details = e.get("details") or {}
            if details.get("status") == "done":
                out["rewound"] = True
                out["rewindTo"] = details.get("rewindTo")
                out["contextBefore"] = details.get("contextBefore")
                out["contextAfter"] = details.get("contextAfter")
                out["doneLastLine"] = e.get("content", "").strip().split("\n")[-1]
            else:
                out.setdefault("rewindOther", []).append(details.get("status"))
        elif e.get("type") == "branch_summary":
            summary = e.get("summary", "")
            cut = summary.find("## Next Steps")
            out["nextSteps"] = summary[cut : cut + 600] if cut >= 0 else None
        elif e.get("type") == "message" and e["message"].get("role") == "assistant":
            m = e["message"]
            calls = [
                (p.get("name"), json.dumps(p.get("arguments"))[:300])
                for p in m.get("content") or []
                if p.get("type") == "toolCall"
            ]
            out["after"].append(
                {
                    "model": f"{m.get('provider')}/{m.get('model')}",
                    "text": text_of(m)[:700],
                    "calls": calls,
                }
            )
    print(json.dumps(out, indent=1, ensure_ascii=False))


if __name__ == "__main__":
    main(sys.argv[1])
