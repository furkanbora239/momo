#!/usr/bin/env python3
"""Generate fiction only. Latent skills determine labels; none appear as schema tags."""

import argparse
from pathlib import Path
import random

from schema import VERSION, canonical, cost, eligible, validate

# Each split has distinct task subdomains, request constructions and card prose.
# The shared subject vocabulary is intentional; the menu families are not aliases.
TASKS = {
    "train": (
        (("Repair a Python regression in the parser", "Trace a failing JavaScript build and fix the code"),
         ("Python code debugging and regression tests", "Misses regressions when editing application code")),
        (("Condense a long meeting transcript into a summary", "Summarize an interview and retain decisions"),
         ("Transcript summarization and action item extraction", "Drops details from long transcripts")),
        (("Compare financial tables and calculate quarterly variance", "Reconcile invoice totals from CSV records"),
         ("Tables, arithmetic and financial reconciliation", "Unreliable arithmetic in tables")),
        (("Rewrite the product announcement as a clear email", "Draft an accessible customer email about a delay"),
         ("Editing customer correspondence and email tone", "Awkward tone in customer correspondence")),
    ),
    "dev": (
        (("Find why a Rust service deadlocks during a deployment", "Explain a race condition in a code patch"),
         ("Diagnoses code and concurrency failures", "Weak debugging of code under load")),
        (("Create a short summary of takeaways from deposition transcripts", "Extract key decisions from hearing minutes"),
         ("Digesting transcripts and extracting key decisions", "Omits summaries of hearing details")),
        (("Audit payroll totals and identify numerical discrepancies", "Calculate tax subtotals from spreadsheet tables"),
         ("Arithmetic checks in payroll sheets and tables", "Flaky precision in spreadsheet arithmetic")),
        (("Copyedit the warranty notice for a friendly tone", "Adjust the tone of our renewal email"),
         ("Polishing email tone and instructions", "Poor customer email phrasing")),
    ),
    "test": (
        (("Review a kernel code change and isolate the crashing pointer", "Identify the broken build rule in compiler code"),
         ("Root cause analysis of code crashes and builds", "Unsteady code diagnosis in compilers")),
        (("Sift a workshop transcript for unresolved questions", "Produce a summary of agenda changes after reading the minutes"),
         ("Summaries of workshop transcripts with retained decisions", "Loses key details in transcript digests")),
        (("Calculate table totals for a warehouse inventory audit", "Check a ledger for rounding errors in the totals"),
         ("Cross checks values and totals in numerical tables", "Poor calculation with warehouse tables")),
        (("Polish a cancellation email to sound considerate", "Draft an email to announce revised clinic hours"),
         ("Clear practical email copy with considerate phrasing", "Uneven tone while drafting notices and email")),
    ),
}

# Different latent support shapes, limits, and price regimes. Strength is not
# determined by price. Profile generation never consults task phrasing or choice.
FAMILIES = {
    "train": [((0,), 28_000, .28), ((1,), 35_000, 1.1), ((2,), 18_000, .45),
              ((3,), 50_000, .74), ((0, 2), 90_000, .8), ((1, 3), 70_000, .18),
              ((0, 1, 2), 120_000, 1.6), ((1, 2, 3), 65_000, .52)],
    "dev": [((0,), 34_000, .58), ((1,), 88_000, .26), ((2,), 42_000, .67),
            ((3,), 26_000, 1.7), ((0, 1), 58_000, .7), ((2, 3), 110_000, .12),
            ((0, 2, 3), 100_000, 1.3), ((0, 1, 3), 180_000, .4)],
    "test": [((0,), 55_000, 1.25), ((1,), 22_000, .36), ((2,), 52_000, 1.05),
             ((3,), 86_000, .6), ((0, 3), 81_000, .2), ((1, 2), 104_000, .7),
             ((0, 1, 2, 3), 140_000, .08), ((0, 1, 3), 44_000, 1.4)],
}


def rates(value):
    return {"input": value, "output": None if value is None else round(value * 2.7, 4)}


def card_for(rng, catalog, family, offset, flat):
    skills, context, price = family
    holes = sorted(set(range(4)) - set(skills))
    strength = ". ".join(catalog[k][1][0] for k in skills)
    limitation = catalog[rng.choice(holes)][1][1] if holes else None
    value = .5 if flat else (None if rng.random() < .13 else round(price * rng.uniform(.65, 1.45), 4))
    card = dict(id=f"m{rng.getrandbits(64):016x}",
                allowed=rng.choices([True, False, None], [94, 4, 2])[0],
                available=rng.choices([True, False, None], [95, 4, 1])[0],
                capabilities=rng.choice([["text", "image"], ["text"], ["text"], None]),
                tools=rng.choice([["read", "calculator"], ["read"], [], None]),
                context_tokens=context + offset, max_output_tokens=context // 10,
                strengths=strength, limitations=limitation,
                actual=rates(value), reference=rates(rng.choice([None, .55, 1.55, 2.2])))
    return card, frozenset(skills)


def label(task, skills, menu):
    if not skills:
        return None
    ranking = []
    for card, supported in menu:
        if skills <= supported and eligible(task, card):
            estimate = cost(task, card["actual"])
            price = 0.25 if estimate is None else min(.25, estimate)
            focus = len(supported - skills)
            objective = task["objective"]
            utility = {"price": -price, "quality": -.08 * focus,
                       "balanced": -.025 * focus - price}[objective]
            ranking.append((utility, card["id"]))
    ranking.sort(reverse=True)
    if not ranking or (len(ranking) > 1 and ranking[0][0] - ranking[1][0] < 1e-9):
        return None
    return ranking[0][1]


def fixture(split, rng, index):
    kind = index % 10
    catalog = TASKS[split]
    skills = frozenset(rng.sample(range(4), 2 if kind in (1, 2, 3) else 1))
    text = " Also, ".join(rng.choice(catalog[k][0]) for k in sorted(skills)) + "."
    if kind == 0:
        text, skills = rng.choice({
            "train": ["Open the pod bay doors.", "Proceed with the thing."],
            "dev": ["Do whatever is appropriate.", "Can you identify this bird call?"],
            "test": ["Book a dental appointment.", "What should I do now?"],
        }[split]), frozenset()
    task = dict(text=text, language="fr" if kind == 9 else "en",
                input_tokens=rng.choice([1200, 4100, 16_000, 33_000, 80_000]),
                output_tokens=rng.choice([380, 1000, 2400, 5500]),
                tools=rng.choice([[], [], [], ["read"], ["calculator"]]),
                capabilities=rng.choice([[], [], [], ["text"], ["image"]]),
                objective="balanced", max_usd=rng.choice([None, None, None, .012, .09]))
    if kind == 9:
        task["text"] = {"train": "Résumez la réunion.", "dev": "Vérifiez cet article.",
                        "test": "Rédigez une lettre de plainte."}[split]
    population = FAMILIES[split]
    menu = [card_for(rng, catalog, family, rng.randrange(-800, 1200), kind == 4)
            for family in rng.sample(population, rng.randint(2, len(population)))]
    for objective in ("price", "quality", "balanced"):
        current = dict(task, objective=objective)
        rng.shuffle(menu)
        yield validate(dict(version=VERSION, task=current, candidates=[c for c, _ in menu],
                            label=label(current, skills, menu)), True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("split", choices=TASKS)
    parser.add_argument("output", type=Path)
    parser.add_argument("--seed", type=int, default=2026)
    args = parser.parse_args()
    offset, rows = {"train": (0, 600), "dev": (100000, 140), "test": (200000, 220)}[args.split]
    rng = random.Random(args.seed + offset)
    with args.output.open("x", encoding="utf-8") as stream:
        for index in range(rows):
            for row in fixture(args.split, rng, index):
                stream.write(canonical(row))


if __name__ == "__main__":
    main()
