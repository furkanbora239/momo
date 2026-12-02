"""One shared sparse linear utility function, with a fixed zero abstain action."""

import hashlib
import math
import re
from functools import lru_cache

from schema import cost, eligible

FEATURES = "momo-menu-linear-v1"
MARGIN = 0.35
STOP = set("a an the is are for to from of in by on and or with as at it its this that "
           "be can into without must please use using we need you your our has via".split())


def stem(word):
    # Small, language-specific normalization, not a task/domain dictionary.
    for suffix in ("ization", "ation", "ies", "ing", "ed", "s"):
        if len(word) >= len(suffix) + 4 and word.endswith(suffix):
            return word[:-len(suffix)] + ("y" if suffix == "ies" else "")
    return word


def words(text, limit):
    return tuple(sorted({stem(w) for w in re.findall(r"[a-z]{3,}", (text or "").lower())
                         if w not in STOP})[:limit])


@lru_cache(maxsize=8192)
def hashed(value):
    return int.from_bytes(hashlib.blake2s(value.encode("ascii"), digest_size=4).digest(), "big")


def feature_vector(task, card, query):
    """No ID, label, position or menu-wide statistics used in scoring."""
    objective = task["objective"]
    f = {"bias": 1.0, f"objective:{objective}": 1.0}
    for field, count in (("context_tokens", task["input_tokens"] + task["output_tokens"]),
                         ("max_output_tokens", task["output_tokens"])):
        f[field] = math.log1p(card[field] / max(1, count)) / 16
    for rate_type in ("actual", "reference"):
        for direction, rate in card[rate_type].items():
            key = f"{objective}:{rate_type}:{direction}"
            f[key + ":unknown" if rate is None else key] = (
                1.0 if rate is None else math.log1p(rate) / 4)
    estimate = cost(task, card["actual"])
    if estimate is not None:
        f[f"{objective}:estimated_cost"] = math.log1p(estimate * 100) / 8
    for fact in ("tools", "capabilities"):
        f[fact + ":unknown"] = float(card[fact] is None)
    for section in ("strengths", "limitations"):
        evidence = words(card[section], 24)
        shared = sorted(set(query).intersection(evidence))
        scale = 1 / math.sqrt(max(1, len(query) * len(evidence)))
        f[section + ":unknown"] = float(card[section] is None)
        f[section + ":overlap"] = len(shared) / math.sqrt(max(1, len(query)))
        f[section + ":coverage"] = len(shared) / max(1, len(query))
        f[section + ":length"] = len(evidence) / 24
        for word in shared:
            f[f"{section}:same:{hashed(word) % 2048}"] = 1.0
        for word in query:
            for clue in evidence:
                key = f"{section}:pair:{hashed(word + '/' + clue) % 4096}"
                f[key] = f.get(key, 0.0) + scale
    return f


def prepared(row):
    task = row["task"]
    query = words(task["text"], 24)
    return query, [(card, feature_vector(task, card, query)) for card in row["candidates"]
                   if eligible(task, card)]


def score(weights, vector):
    return math.fsum(weights.get(key, 0.0) * value for key, value in vector.items())


def choose(scored, margin):
    if not scored:
        return None, "no_eligible"
    ranked = sorted(scored, key=lambda pair: pair[1], reverse=True)
    best, value = ranked[0]
    if value <= 0:
        return None, "insufficient_evidence"
    runner_up = ranked[1][1] if len(ranked) > 1 else 0
    if value - max(0, runner_up) <= margin:
        return None, "ambiguous"
    return best, "selected"


def predict(model, row, prepared_row=None, vocabulary=None):
    if row["task"]["language"] != "en":
        return None, "unsupported_language"
    query, candidates = prepared(row) if prepared_row is None else prepared_row
    if not candidates:
        return None, "no_eligible"
    vocab = set(model["vocabulary"]) if vocabulary is None else vocabulary
    if not any(hashed(word) in vocab for word in query):
        return None, "unfamiliar_task"
    return choose([(card["id"], score(model["weights"], vector))
                   for card, vector in candidates], MARGIN)


def baselines(row, candidates):
    task = row["task"]
    cheap = [(card["id"], -estimate) for card, _ in candidates
             if (estimate := cost(task, card["actual"])) is not None]
    cheap.sort(key=lambda pair: pair[1], reverse=True)
    cheapest = cheap[0][0] if cheap and (len(cheap) == 1 or cheap[0][1] > cheap[1][1]) else None
    lexical = choose([(card["id"], f["strengths:overlap"] - f["limitations:overlap"])
                      for card, f in candidates], 0)[0]
    return cheapest, lexical
