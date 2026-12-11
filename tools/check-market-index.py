#!/usr/bin/env python3
"""按 dsh 插件市场索引 format 1 的规则校验 market/index.json。

移植自 @deepseek-ai/dsh-plugin-market-index 的 parseMarketIndex（同一套规则），
在没有 node 的环境里也能先自检，避免把坏索引发出去后用户那边只看到
「PLUGIN_MARKET_INVALID_INDEX」。

用法：python3 tools/check-market-index.py [路径]
"""

import json
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DEFAULT_INDEX = os.path.join(ROOT, "market", "index.json")

LANGUAGE_ID = re.compile(r"^[a-z]{2,8}(?:-[a-z0-9]{1,8})*$")
PACKAGE_NAME = re.compile(r"^(?:@[a-z0-9][a-z0-9._~-]*/)?[a-z0-9][a-z0-9._~-]*$")
NUMERIC = r"(?:0|[1-9]\d*)"
PRERELEASE_PART = r"(?:%s|\d*[a-zA-Z-][0-9a-zA-Z-]*)" % NUMERIC
SEMVER = re.compile(
    r"^%s\.%s\.%s(?:-%s(?:\.%s)*)?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$"
    % (NUMERIC, NUMERIC, NUMERIC, PRERELEASE_PART, PRERELEASE_PART)
)
COMMIT = re.compile(r"^[0-9a-f]{40}$")
PATH_SEGMENT = re.compile(r"^[A-Za-z0-9._@+-]+$")
MAX_PUBLISH_TIMESTAMP = 10 ** 11


class Invalid(Exception):
    pass


def fail(path, reason):
    raise Invalid("%s %s" % (path, reason))


def localized(value, path):
    if isinstance(value, str):
        if value.strip() == "":
            fail(path, "must be a string with a non-whitespace character")
        return value
    if not isinstance(value, dict):
        fail(path, "must be a string or object")
    for language, member in value.items():
        if not LANGUAGE_ID.match(language):
            fail("%s.%s" % (path, language), "must be keyed by a lowercase language id")
        if not isinstance(member, str) or member.strip() == "":
            fail("%s.%s" % (path, language), "must be a non-empty string")
    if "en" not in value:
        fail(path, "must contain en")
    return value


def http_url(value, path, protocols, allow_query_and_fragment):
    if not isinstance(value, str) or value.strip() == "":
        fail(path, "must be a non-empty string")
    if not re.match(r"^[a-zA-Z][a-zA-Z0-9+.-]*://", value):
        fail(path, "must be an absolute URL")
    protocol = value.split("://", 1)[0].lower() + ":"
    if protocol not in protocols:
        fail(path, "must use %s" % " or ".join(protocols))
    rest = value.split("://", 1)[1]
    authority = rest.split("/", 1)[0]
    if "@" in authority:
        fail(path, "must not contain credentials")
    if not allow_query_and_fragment and ("?" in value or "#" in value):
        fail(path, "must not contain a query or fragment")
    return value


def declarations(value, path):
    if not isinstance(value, dict):
        fail(path, "must be an object")
    result = {}
    for member_id, member in value.items():
        if member_id == "":
            fail(path, "must not declare an empty id")
        if not isinstance(member, dict):
            fail("%s.%s" % (path, member_id), "must be an object")
        result[member_id] = {"title": localized(member.get("title"), "%s.%s.title" % (path, member_id))}
    return result


def path_segments(value, path):
    if not isinstance(value, str) or value.strip() == "":
        fail(path, "must be a non-empty string")
    for segment in value.split("/"):
        if segment in (".", "..") or not PATH_SEGMENT.match(segment):
            fail(path, "must be a relative directory of letters, digits, and ._@+- segments")
    return value


def git_url(value, path):
    url = http_url(value, path, ["https:"], False)
    if not re.match(r"^https://[^/]+(?:/[^/]+){2,}$", url):
        fail(path, "must name a repository with at least two path segments")
    if re.search(r"\.(?:tgz|tar\.gz)$", url, re.IGNORECASE):
        fail(path, "must name a repository, not a tarball")
    return url


def source(value, path):
    if not isinstance(value, dict):
        fail(path, "must be an object")
    kind = value.get("type")
    if kind == "npm":
        registry = value.get("registry")
        if registry is not None:
            http_url(registry, "%s.registry" % path, ["https:", "http:"], False)
        return {}
    if kind == "git":
        commit = value.get("commit")
        if not isinstance(commit, str) or not COMMIT.match(commit):
            fail("%s.commit" % path, "must be a lowercase 40-hex-digit commit SHA")
        git_url(value.get("url"), "%s.url" % path)
        if "path" in value:
            path_segments(value["path"], "%s.path" % path)
        return {}
    fail("%s.type" % path, 'must be "npm" or "git"')
    return {}


def plugin_metadata(value, path, index_metadata):
    if value is None or value == {}:
        value = {}
    if not isinstance(value, dict):
        fail(path, "must be an object")
    if value.get("category") is not None:
        category = value["category"]
        if not isinstance(category, str) or category not in index_metadata["categories"]:
            fail("%s.category" % path, "references undeclared category")
    keywords = value.get("keywords") or []
    if not isinstance(keywords, list) or any(not isinstance(item, str) for item in keywords):
        fail("%s.keywords" % path, "must be an array of strings")
    labels = value.get("labels") or []
    for position, label in enumerate(labels):
        if not isinstance(label, str) or label not in index_metadata["labels"]:
            fail("%s.labels[%d]" % (path, position), "references undeclared label")
    if len(set(labels)) != len(labels):
        fail("%s.labels" % path, "must not repeat a label")
    sort_keys = value.get("sortKeys") or {}
    if not isinstance(sort_keys, dict):
        fail("%s.sortKeys" % path, "must be an object")
    for key, sort_value in sort_keys.items():
        if key not in index_metadata["sortKeys"]:
            fail("%s.sortKeys.%s" % (path, key), "references undeclared sort key")
        if sort_value is None:
            continue
        if not isinstance(sort_value, (int, float)) or isinstance(sort_value, bool):
            fail("%s.sortKeys.%s" % (path, key), "must be a finite number")


def main():
    target = sys.argv[1] if len(sys.argv) > 1 else DEFAULT_INDEX
    try:
        with open(target, encoding="utf-8") as handle:
            document = json.load(handle)
    except Exception as error:
        print("FAIL $ 不是合法 JSON：%s" % error)
        return 1

    try:
        if not isinstance(document, dict):
            fail("$", "must be an object")
        if document.get("format") != 1:
            fail("$.format", "must be 1")
        localized(document.get("title"), "$.title")
        if "description" in document:
            localized(document["description"], "$.description")

        raw_metadata = document.get("metadata") or {}
        index_metadata = {
            "categories": declarations(raw_metadata.get("categories", {}), "$.metadata.categories"),
            "labels": declarations(raw_metadata.get("labels", {}), "$.metadata.labels"),
            "sortKeys": declarations(raw_metadata.get("sortKeys", {}), "$.metadata.sortKeys"),
        }

        plugins = document.get("plugins")
        if not isinstance(plugins, list):
            fail("$.plugins", "must be an array")
        names = set()
        specs = []
        for position, entry in enumerate(plugins):
            at = "$.plugins[%d]" % position
            if not isinstance(entry, dict):
                fail(at, "must be an object")
            name = entry.get("name")
            if not isinstance(name, str) or not PACKAGE_NAME.match(name) or len(name) > 214:
                fail("%s.name" % at, "must be a valid npm package name")
            if name in names:
                fail("%s.name" % at, "duplicates %s" % name)
            names.add(name)
            for optional in ("title", "description"):
                if optional in entry:
                    localized(entry[optional], "%s.%s" % (at, optional))
            if "author" in entry and not isinstance(entry["author"], str):
                fail("%s.author" % at, "must be a string")
            if "homepage" in entry:
                http_url(entry["homepage"], "%s.homepage" % at, ["https:", "http:"], True)
            if "repository" in entry:
                repository = entry["repository"]
                if not isinstance(repository, dict):
                    fail("%s.repository" % at, "must be an object")
                http_url(repository.get("url"), "%s.repository.url" % at, ["https:", "http:"], False)
                if "directory" in repository:
                    path_segments(repository["directory"], "%s.repository.directory" % at)
            plugin_metadata(entry.get("metadata"), "%s.metadata" % at, index_metadata)

            versions = entry.get("versions")
            if not isinstance(versions, list) or not versions:
                fail("%s.versions" % at, "must be a non-empty array")
            seen = set()
            for v_position, version in enumerate(versions):
                v_at = "%s.versions[%d]" % (at, v_position)
                if not isinstance(version, dict):
                    fail(v_at, "must be an object")
                text = version.get("version")
                if not isinstance(text, str) or not SEMVER.match(text):
                    fail("%s.version" % v_at, "must be an exact SemVer version")
                if text in seen:
                    fail("%s.version" % v_at, "duplicates %s" % text)
                seen.add(text)
                stamp = version.get("publishTimestamp")
                if isinstance(stamp, bool) or not isinstance(stamp, int) or not 0 <= stamp < MAX_PUBLISH_TIMESTAMP:
                    fail("%s.publishTimestamp" % v_at, "must be an integer number of Unix seconds in [0, 10^11)")
                source(version.get("source"), "%s.source" % v_at)
                if version.get("source", {}).get("type") == "git":
                    git_source = version["source"]
                    url = git_source["url"]
                    url = url if url.endswith(".git") else url + ".git"
                    specs.append("git+%s#%s%s" % (
                        url, git_source["commit"],
                        "" if "path" not in git_source else "&path:/%s" % git_source["path"]))
        print("[ok] %s" % os.path.relpath(target, ROOT))
        for spec in specs:
            print("     安装目标：%s" % spec)
        return 0
    except Invalid as error:
        print("[FAIL] %s" % error)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
