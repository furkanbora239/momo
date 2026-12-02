"""Strict v1 JSONL contract and deterministic hard policy."""

import json
import re

VERSION = "momo-menu-v1"
MAX_LINE = 256 * 1024
MAX_TOKENS = 10_000_000


def require(ok, message):
    if not ok:
        raise ValueError(message)


def pairs(items):
    result = {}
    for key, value in items:
        require(key not in result, "duplicate JSON key")
        result[key] = value
    return result


def read_json(raw):
    return json.loads(raw, object_pairs_hook=pairs)


def fields(value, names):
    require(type(value) is dict and value.keys() == set(names.split()),
            f"expected fields: {names}")


def number(value, ceiling, *, integer=False, nullable=False):
    if nullable and value is None:
        return
    types = (int,) if integer else (int, float)
    require(type(value) in types and 0 <= value <= ceiling, "number out of range or wrong type")


def text(value):
    require(type(value) is str and len(value) <= 2000 and bool(value.strip())
            and all(not 0xD800 <= ord(c) <= 0xDFFF for c in value), "invalid text")


def tags(value, nullable=False):
    if value is None and nullable:
        return
    require(type(value) is list and len(value) <= 24, "invalid tag list")
    for tag in value:
        require(type(tag) is str and re.fullmatch(r"[a-z][a-z0-9_-]{0,31}", tag),
                "invalid tag")
    require(len(set(value)) == len(value), "duplicate tag")


def cost(task, rates):
    # Rates are USD / million tokens. Reference rates never enter a budget gate.
    total = 0.0
    for direction in ("input", "output"):
        count = task[f"{direction}_tokens"]
        rate = rates[direction]
        if count and rate is None:
            return None
        total += count * (rate or 0)
    return total / 1_000_000


def eligible(task, card):
    return (task["language"] == "en"
            and card["allowed"] is True and card["available"] is True
            and card["context_tokens"] is not None
            and task["input_tokens"] + task["output_tokens"] <= card["context_tokens"]
            and card["max_output_tokens"] is not None
            and task["output_tokens"] <= card["max_output_tokens"]
            and set(task["tools"]) <= set(card["tools"] or ())
            and set(task["capabilities"]) <= set(card["capabilities"] or ())
            and (task["max_usd"] is None
                 or ((estimate := cost(task, card["actual"])) is not None
                     and estimate <= task["max_usd"])))


def validate(row, labeled):
    root = "version task candidates" + (" label" if labeled else "")
    fields(row, root)
    require(row["version"] == VERSION, "unsupported record version")
    task = row["task"]
    fields(task, "text language input_tokens output_tokens tools capabilities objective max_usd")
    text(task["text"])
    require(type(task["language"]) is str
            and re.fullmatch(r"[a-z]{2,8}(-[a-z0-9]{2,8})*", task["language"]),
            "invalid language tag")
    number(task["input_tokens"], MAX_TOKENS, integer=True)
    number(task["output_tokens"], MAX_TOKENS, integer=True)
    require(task["output_tokens"] > 0, "output_tokens must be positive")
    number(task["max_usd"], 1_000_000, nullable=True)
    tags(task["tools"])
    tags(task["capabilities"])
    require(task["objective"] in ("price", "quality", "balanced"), "invalid objective")
    menu = row["candidates"]
    require(type(menu) is list and len(menu) <= 24, "invalid menu")
    ids = set()
    for card in menu:
        fields(card, "id allowed available capabilities tools context_tokens max_output_tokens "
                     "strengths limitations actual reference")
        key = card["id"]
        require(type(key) is str and re.fullmatch(r"[A-Za-z0-9_-]{1,80}", key)
                and key not in ids, "invalid or duplicate opaque id")
        ids.add(key)
        for flag in ("allowed", "available"):
            require(card[flag] is None or type(card[flag]) is bool, "invalid policy flag")
        tags(card["tools"], nullable=True)
        tags(card["capabilities"], nullable=True)
        for limit in ("context_tokens", "max_output_tokens"):
            number(card[limit], MAX_TOKENS, integer=True, nullable=True)
        if card["context_tokens"] is not None and card["max_output_tokens"] is not None:
            require(card["max_output_tokens"] <= card["context_tokens"], "inconsistent limits")
        for evidence in ("strengths", "limitations"):
            if card[evidence] is not None:
                text(card[evidence])
        for key in ("actual", "reference"):
            fields(card[key], "input output")
            for rate in card[key].values():
                number(rate, 100_000, nullable=True)
    if labeled and row["label"] is not None:
        require(type(row["label"]) is str and any(
            c["id"] == row["label"] and eligible(task, c) for c in menu),
            "label does not select an eligible candidate")
    return row


def records(path, labeled, digest=None):
    with open(path, "rb") as source:
        line = 0
        while raw := source.readline(MAX_LINE + 1):
            line += 1
            try:
                require(len(raw) <= MAX_LINE, "line exceeds 256 KiB")
                row = validate(read_json(raw.decode("utf-8")), labeled)
            except (ValueError, RecursionError) as error:
                # Don't echo user text or filesystem paths into shareable reports.
                raise ValueError(f"line {line}: {error if type(error) is ValueError else 'invalid JSON'}") from None
            if digest is not None:
                digest.update(raw)
            yield row
        require(line > 0, "empty JSONL")


def canonical(value):
    return json.dumps(value, ensure_ascii=True, allow_nan=False, sort_keys=True,
                      separators=(",", ":")) + "\n"
