"""Compare changed lines with their own C++ definition before the run."""
from collections import Counter
import json
import re
import subprocess
import sys

sys.path.append("/opt/gc/searcher/tree")
import tree_sitter
import tree_sitter_cpp

START = "15ffa7ee5fa9a29f19189bc630e52a0c7d056ae4"
parser = tree_sitter.Parser(tree_sitter.Language(tree_sitter_cpp.language()))


def key(text):
    return text.translate(None, b" \t")


def changes(patch):
    """One-based patch row and line number on the appropriate side of each hunk."""
    files = {}
    path = old = new = None
    for row, line in enumerate(patch.encode().split(b"\n"), 1):
        if line.startswith(b"diff --git "):
            match = re.fullmatch(rb"diff --git a/([\w./+-]+) b/\1", line)
            path = match[1].decode() if match else None
            old = new = None
        elif path and (h := re.match(rb"@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@", line)):
            old, new = int(h[1]), int(h[2])
        elif old is not None:
            mark, text = line[:1], line[1:]
            if mark in (b"+", b"-") and not re.fullmatch(rb"[{};]*(?:else|break;|continue;|return;|default:)?[{};]*", key(text)):
                files.setdefault(path, []).append((row, mark, new if mark == b"+" else old, text))
            old += mark in (b"-", b" ")
            new += mark in (b"+", b" ")
    return files


def definitions(data):
    """Only unique declarations, including class, namespace and overload."""
    out = {}
    todo = [(parser.parse(data).root_node, ())]
    while todo:
        node, scope = todo.pop()
        if node.type == "function_definition":
            decl = node.child_by_field_name("declarator")
            body = node.child_by_field_name("body")
            if not body or not decl or decl.has_error or body.is_missing:
                continue
            name = (*scope, key(decl.text))
            span = node.start_point.row + 1, node.end_point.row + 1
            out[name] = None if name in out else span
            continue
        if node.type in ("class_specifier", "struct_specifier", "namespace_definition", "union_specifier"):
            owner = node.child_by_field_name("name")
            if not owner or owner.has_error:
                continue
            scope = (*scope, key(owner.text))
        # Macros can put a well-formed definition inside an error recovery node.
        if node.type != "compound_statement":
            todo.extend((child, scope) for child in reversed(node.named_children))
    return {name: span for name, span in out.items() if span}


def blame(base, path, removed):
    ranges = [arg for line in removed for arg in ("-L", f"{line},{line}")]
    raw = subprocess.check_output(["git", "blame", "--line-porcelain", *ranges, START + ".." + base, "--", path])
    for entry in re.split(rb"(?m)(?=^[a-f0-9]{40} \d+ \d+)", raw):
        if b"\ncommitter-mail <engine@example.invalid>\n" in entry and b"\nboundary\n" not in entry:
            commit, _, line = entry.splitlines()[0].split()[:3]
            yield removed[int(line)], commit.decode()


def origins(patch, base, rev):
    files = changes(patch)
    if not files or subprocess.run(["git", "merge-base", "--is-ancestor", START, base]).returncode:
        return []
    # Read committed blobs, never a worker's working copy or a hunk title.
    names = [f"{sha}:{path}\n" for path in files for sha in (START, base, rev)]
    raw = subprocess.check_output(["git", "cat-file", "--batch"], input="".join(names).encode())

    def blobs():
        at = 0
        for _ in names:
            end = raw.index(b"\n", at)
            header = raw[at:end].split()
            at = end + 1
            if header[-1] == b"missing":
                yield b""
            else:
                length = int(header[-1])
                yield raw[at:at + length]
                at += length + 1

    stream = blobs()
    labels = []
    for path, rows in files.items():
        original, before, after = next(stream), next(stream), next(stream)
        if not original or not before or not after:
            continue
        first = definitions(original)
        old = first if before == original else definitions(before)
        new = first if after == original else definitions(after)
        shared = first.keys() & old.keys() & new.keys()
        lines = original.split(b"\n")
        original_counts = {}
        removed = {}
        for mark, data, current in [(b"-", before, old), (b"+", after, new)]:
            if mark == b"-" and before == original:
                continue
            source = data.split(b"\n")
            counts = {}
            for row, sign, number, text in rows:
                if sign != mark or not 1 <= number <= len(source) or source[number - 1] != text:
                    continue
                matches = [name for name, (lo, hi) in current.items() if lo <= number <= hi]
                if len(matches) != 1 or matches[0] not in shared:
                    continue
                name = matches[0]
                # A line shift is fine. Skip definitions that changed order.
                if any((first[n] < first[name]) != (other[n] < other[name])
                       for other in (old, new) for n in shared):
                    continue
                if name not in original_counts:
                    start, end = first[name]
                    original_counts[name] = Counter(map(key, lines[start - 1:end]))
                if name not in counts:
                    start, end = current[name]
                    counts[name] = Counter(map(key, source[start - 1:end]))
                # The new side must fit the original count. Only a surplus
                # on the old side can identify a removed worker copy.
                extra = counts[name][key(text)] > original_counts[name][key(text)]
                if sign == b"+" and not extra:
                    labels.append((row, "people"))
                if sign == b"-" and extra:
                    removed[number] = row
        if removed:
            labels.extend(blame(base, path, removed))
    return sorted(labels)


if __name__ == "__main__":
    request = json.load(sys.stdin)
    print(json.dumps(origins(request["patch"], request["base"], request["rev"])))
