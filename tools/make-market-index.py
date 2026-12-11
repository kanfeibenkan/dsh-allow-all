#!/usr/bin/env python3
"""生成/更新插件市场索引 market/index.json。

用法：
    python3 tools/make-market-index.py OWNER REPO COMMIT [VERSION] [TIMESTAMP]

    OWNER      GitHub 用户名或组织
    REPO       仓库名
    COMMIT     tag 指向的 40 位 commit SHA（小写十六进制）
    VERSION    可选，默认读 package.json 的 version
    TIMESTAMP  可选，Unix 秒；默认取当前时间

为什么要单独一步：市场索引里的 git 源必须钉在**具体 commit** 上，而索引文件本身要
在该 commit 之后才能提交（否则 url#commit 指向的树里还没有 index.json 的这次更新）。
所以顺序是：push 代码 → 打 tag → 拿到 tag 的 commit → 生成索引 → 再提交索引。
"""

import json
import os
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PACKAGE = os.path.join(ROOT, "package.json")
INDEX = os.path.join(ROOT, "market", "index.json")


def main() -> int:
    if len(sys.argv) < 4:
        print(__doc__.strip())
        return 2
    owner, repo, commit = sys.argv[1], sys.argv[2], sys.argv[3].lower()
    manifest = json.load(open(PACKAGE, encoding="utf-8"))
    version = sys.argv[4] if len(sys.argv) > 4 else manifest["version"]
    timestamp = int(sys.argv[5]) if len(sys.argv) > 5 else int(time.time())

    if len(commit) != 40 or any(c not in "0123456789abcdef" for c in commit):
        print("commit 必须是 40 位小写十六进制 SHA，收到：%r" % commit)
        return 2

    with open(INDEX, encoding="utf-8") as handle:
        index = json.load(handle)

    index.pop("_note", None)
    index["title"] = {"en": "%s index" % manifest["name"], "zh": "%s 插件索引" % manifest["name"]}
    entry = index["plugins"][0]
    entry["author"] = owner
    entry["homepage"] = "https://github.com/%s/%s" % (owner, repo)
    entry["repository"] = {"url": "https://github.com/%s/%s" % (owner, repo)}
    entry["versions"] = [{
        "version": version,
        "publishTimestamp": timestamp,
        "source": {
            "type": "git",
            "url": "https://github.com/%s/%s" % (owner, repo),
            "commit": commit,
        },
    }]

    with open(INDEX, "w", encoding="utf-8") as handle:
        json.dump(index, handle, ensure_ascii=False, indent=2)
        handle.write("\n")
    print("已写入 %s" % os.path.relpath(INDEX, ROOT))
    print("  version = %s  commit = %s  timestamp = %d" % (version, commit, timestamp))
    print("  别人添加索引地址后，看到的安装目标就是：")
    print("  git+https://github.com/%s/%s.git#%s" % (owner, repo, commit))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
