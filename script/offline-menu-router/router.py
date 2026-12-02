#!/usr/bin/env python3
"""Offline validator, trainer, evaluator and predictor."""

import argparse
from collections import Counter, defaultdict
import hashlib
import math
from pathlib import Path
import random
import sys

from schema import canonical, fields, read_json, records, require
from scorer import FEATURES, MARGIN, baselines, hashed, predict, prepared, score, words

ARTIFACT = "momo-menu-weights-v1"
BATCH = 32
MAX_ARTIFACT = 2 * 1024 * 1024
MAX_VOCAB = 8192


def load(path):
    with path.open("rb") as stream:
        raw = stream.read(MAX_ARTIFACT + 1)
    require(len(raw) <= MAX_ARTIFACT, "weights file too large")
    model = read_json(raw.decode("utf-8"))
    fields(model, "version features weights vocabulary manifest")
    require(model["version"] == ARTIFACT and model["features"] == FEATURES,
            "unsupported weights or feature version")
    vocab, weights = model["vocabulary"], model["weights"]
    require(type(vocab) is list and len(vocab) <= MAX_VOCAB
            and all(type(v) is int and 0 <= v < 2**32 for v in vocab)
            and vocab == sorted(set(vocab)), "invalid vocabulary")
    require(type(weights) is dict and len(weights) <= 13000 and all(
        len(key) <= 80 and type(val) in (float, int) and -100 <= val <= 100
        for key, val in weights.items()), "invalid weights")
    require(type(model["manifest"]) is dict, "invalid manifest")
    return model


def update(weights, row, step):
    _, menu = prepared(row)
    if not menu:
        return
    # Train a conditional softmax over the current eligible menu and the null
    # action. The null logit is fixed; only shared candidate weights change.
    logits = [score(weights, vector) for _, vector in menu]
    peak = max(0, *logits)
    masses = [math.exp(value - peak) for value in logits]
    total = math.fsum([math.exp(-peak), *masses])
    delta = defaultdict(list)
    for (card, vector), mass in zip(menu, masses):
        residual = float(card["id"] == row["label"]) - mass / total
        for key, value in vector.items():
            delta[key].append(residual * value)
    for key, values in delta.items():
        weights[key] = max(-100, min(100, weights.get(key, 0) + step * math.fsum(values)))


def train(args):
    require(1 <= args.epochs <= 30, "epochs must be in [1, 30]")
    rng = random.Random(args.seed)
    weights, vocab = {}, {}
    first_hash = None
    for epoch in range(args.epochs):
        digest = hashlib.sha256()
        batch = []
        count = positive = 0
        for row in records(args.data, True, digest):
            count += 1
            positive += row["label"] is not None
            if epoch == 0 and row["task"]["language"] == "en":
                for word in words(row["task"]["text"], 24):
                    key = hashed(word)
                    if key in vocab or len(vocab) < MAX_VOCAB:
                        vocab[key] = True
            batch.append(row)
            if len(batch) == BATCH:
                rng.shuffle(batch)
                for example in batch:
                    update(weights, example, 0.2 / math.sqrt(1 + epoch / 4))
                batch.clear()
        rng.shuffle(batch)
        for example in batch:
            update(weights, example, 0.2 / math.sqrt(1 + epoch / 4))
        first_hash = first_hash or digest.hexdigest()
        require(first_hash == digest.hexdigest(), "training data changed during fit")
        require(positive > 0, "training data needs at least one eligible positive label")
    manifest = dict(train_sha256=first_hash, rows=count, positives=positive, epochs=args.epochs,
                    seed=args.seed, margin=MARGIN, python=sys.version.split()[0])
    model = dict(version=ARTIFACT, features=FEATURES, manifest=manifest,
                 weights={k: v for k, v in weights.items() if v}, vocabulary=sorted(vocab))
    encoded = canonical(model)
    require(len(encoded) <= MAX_ARTIFACT, "generated weights too large")
    with args.weights.open("x", encoding="utf-8") as destination:
        destination.write(encoded)
    print(canonical(manifest), end="")


def evaluate(args, model, vocab):
    groups = defaultdict(lambda: defaultdict(Counter))
    reasons = Counter()
    digest = hashlib.sha256()
    ablated = dict(model, weights={k: v for k, v in model["weights"].items() if ":pair:" not in k})
    for row in records(args.data, True, digest):
        prep = prepared(row)
        selected, reason = predict(model, row, prep, vocab)
        reasons[reason] += 1
        expected = row["label"]
        results = (selected, predict(ablated, row, prep, vocab)[0], *baselines(row, prep[1]))
        menu_prices = {(c["actual"]["input"], c["actual"]["output"]) for c in row["candidates"]}
        price_slice = ("constant_actual" if len(menu_prices) == 1 and None not in next(iter(menu_prices))
                       else "varied_or_unknown_actual")
        for group in ("all", row["task"]["objective"], price_slice):
            for variant, result in zip(("linear", "no_pairs", "cheapest", "lexical"), results):
                m = groups[group][variant]
                m["rows"] += 1
                m["exact"] += result == expected
                m["answered"] += result is not None
                m["correct_abstain"] += result is None and expected is None
                m["missed_route"] += result is None and expected is not None
                m["false_route"] += result is not None and expected is None
                m["wrong_candidate"] += result is not None and expected is not None and result != expected
    print(canonical(dict(data_sha256=digest.hexdigest(), metrics=groups, linear_reasons=reasons)), end="")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    for name in ("validate", "train", "eval", "predict"):
        sub = commands.add_parser(name)
        sub.add_argument("data", type=Path)
        if name == "validate":
            sub.add_argument("--labeled", action="store_true")
        else:
            sub.add_argument("weights", type=Path)
        if name == "train":
            sub.add_argument("--seed", type=int, default=2026)
            sub.add_argument("--epochs", type=int, default=6)
    args = parser.parse_args()
    try:
        if args.command == "validate":
            print(canonical({"valid_rows": sum(1 for _ in records(args.data, args.labeled))}), end="")
        elif args.command == "train":
            train(args)
        else:
            model = load(args.weights)
            vocab = set(model["vocabulary"])
            if args.command == "eval":
                evaluate(args, model, vocab)
            else:
                for row in records(args.data, False):
                    selected, reason = predict(model, row, vocabulary=vocab)
                    print(canonical(dict(id=selected, reason=reason)), end="")
    except (OSError, ValueError, RecursionError) as error:
        parser.exit(2, f"{error}\n")


if __name__ == "__main__":
    main()
