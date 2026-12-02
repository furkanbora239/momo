# Offline dynamic menu router

A standalone momo experiment. It scores the cards you supply now, or abstains.
It does not query a catalog, read the routing ledger, call a teacher or provider,
dispatch a task, or change momo/OpenCode configuration. Python 3.10+ stdlib only.

## Run it

From a clean copy of this directory (or set `D` to the absolute path):

```sh
D=script/offline-menu-router
umask 077
ROOT="${XDG_STATE_HOME:-$HOME/.local/state}/momo/offline-menu-router"
mkdir -p "$ROOT"
RUN=$(mktemp -d "$ROOT/run.XXXXXX")
export PYTHONDONTWRITEBYTECODE=1
python3 -m unittest discover -s "$D" -v
python3 "$D/router.py" validate "$D/sample.jsonl"
python3 "$D/bootstrap.py" train "$RUN/train.jsonl"
python3 "$D/bootstrap.py" dev "$RUN/dev.jsonl"
python3 "$D/router.py" validate --labeled "$RUN/train.jsonl"

# Linux systemd user session; CPU 0 must be in `taskset -pc $$`.
# This machine's Python reserves substantial virtual address space, so cap
# resident/cgroup memory rather than using a 250 MB address-space limit.
systemd-run --user --scope --quiet -p MemoryMax=240M -p MemorySwapMax=0 \
  /usr/bin/time -f 'wall_s=%e max_rss_kib=%M exit=%x' -o "$RUN/train.time" \
  nice -n 15 taskset -c 0 timeout 120 \
  python3 "$D/router.py" train "$RUN/train.jsonl" "$RUN/weights.json" \
    --seed 2026 --epochs 6 >"$RUN/manifest.json"

python3 "$D/router.py" predict "$D/sample.jsonl" "$RUN/weights.json"
python3 "$D/router.py" eval "$RUN/dev.jsonl" "$RUN/weights.json" >"$RUN/dev-metrics.json"

# Only after freezing training choices; don't tune against this result.
python3 "$D/bootstrap.py" test "$RUN/test.jsonl"
python3 "$D/router.py" eval "$RUN/test.jsonl" "$RUN/weights.json" >"$RUN/test-metrics.json"
```

Training uses one process, one thread, a seeded 32-record shuffle buffer and
online conditional softmax updates. There is one shared candidate scorer, not
one class or parameter set per model. Abstention is a fixed zero-score action;
weak evidence, near ties, unfamiliar tasks and policy exclusion can all cause
abstention. Example prediction: `{"id":"onyx_71","reason":"selected"}`.
Weights carry a format version, feature version, training byte digest, seed,
epoch count and margin. They are not a calibrated probability model. Use a new
output filename for each run; train refuses to overwrite weights. A nonzero
CLI exit invalidates the whole run, even if `predict` emitted some prior rows.

For a durable copy, copy the committed directory to a private user-state
directory and set `D` to that path. The provenance for any saved copy can
include its commit ID, source hashes, and `sha256sum "$RUN/weights.json"`.

## `momo-menu-v1` contract

UTF-8 JSONL, one object per line, no blank lines, duplicate keys or extra fields.
The writer uses sorted keys, compact separators and one newline. The reader also
accepts other valid JSON formatting on a single line. `sample.jsonl` is a full
inference record. Train/eval use the exact same record plus `label`.

| Field | Meaning |
| --- | --- |
| `version` | Literal `momo-menu-v1`. |
| `task.text`, `task.language` | English plain text, and caller-attested `en`; any other language tag abstains. This does not detect a mislabeled language. |
| `task.input_tokens`, `task.output_tokens` | Nonnegative input estimate and positive output reservation. Both count toward context. |
| `task.tools`, `task.capabilities` | Required lowercase fact tags; `[]` means no requirement. |
| `task.objective`, `task.max_usd` | `price`, `quality` or `balanced`; optional budget expressed as number or `null`. |
| `candidates[].id` | Unique, opaque ASCII `[A-Za-z0-9_-]` key, 1–80 characters. Only handles training target lookup and prediction output. |
| `candidates[].allowed`, `candidates[].available` | Trusted caller snapshot of policy and availability; only `true` is eligible. `null` is unknown. |
| `candidates[].context_tokens`, `candidates[].max_output_tokens` | Known hard limits or `null`; unknown limits fail closed. |
| `candidates[].tools`, `candidates[].capabilities` | Known tag lists (including `[]`) or `null`; `null` never satisfies a positive requirement. |
| `candidates[].strengths`, `candidates[].limitations` | Natural-language English observations or `null`. Strip identifiers, brands, confidential text and label signals. `null` is not evidence of absence. |
| `candidates[].actual`, `candidates[].reference` | Each has `input` and `output`, in USD per million tokens. `null` is unknown, `0` is verified free. A budget uses actual rates only and fails closed on an unknown rate for nonzero usage. |
| `label` | Training/eval only: chosen eligible opaque ID, or `null` for audited abstention. An unreviewed sample is not a null label. |

Limits: 256 KiB per line, 24 candidates, 2,000 characters per text field,
24 tags per list. Hard gates are outside the model. Revalidate policy, prices,
availability and limits independently before any future dispatch. Quality is
inferred from evidence, not a verified task outcome. The scorer receives lexical
overlap, learned hashed task/card term-pair interactions, token limit headroom,
tool/capability unknown flags and objective-conditioned rate/unknown features.
It never receives IDs, names, providers, labels or menu positions as features.
Do not hide these in prose or tags. Explicit fact tags are checked by policy;
there is no topic-to-candidate lookup.

## Bootstrap evidence

Training uses 1,800 fictional rows (547 choices). The generator labels hidden
task needs against hidden card skills, policy, specialization and actual cost.
It independently shuffles menus and repeats each task/menu under the three
objectives. Dev (420 rows) and final test (660 rows) use separate fictional
profile families, request templates and candidate descriptions, not a random
row split or renamed copies. They share broad subject areas and some vocabulary;
the objective triplets are correlated, so the test is 220 scenario groups,
not 660 independent real tasks. The test also includes mixed skills, constant
prices, unknown rates, unseen IDs and null labels. Earlier candidates for the
scorer used dev only. The final test was opened after freezing the scorer.

| Held-out test | Exact / 660 | Routed | Correct abstain | False route on null | Missed route | Wrong choice |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Linear | 559 | 196 | 395 | 13 | 69 | 19 |
| Linear with term-pair weights zeroed | 557 | 201 | 392 | 16 | 67 | 20 |
| Lexical overlap minus limitations | 558 | 210 | 378 | 30 | 72 | 0 |
| Cheapest eligible known actual cost | 438 | 363 | 273 | 135 | 24 | 63 |

Linear exact match: price 193/220, balanced 185/220, quality 181/220,
constant actual rates 51/66 (lexical: 54/66). Dev exact match was 314/420
versus lexical 346/420. The learned model reduces false routes on this test,
but makes some wrong picks where lexical makes none. One extra exact test
match is not convincing evidence of a general gain. A controlled regression
shows that learned term pairs can distinguish evidence with zero exact word
overlap; the holdout ablation gain is only two rows. Do not deploy these
weights or interpret the result as quality on a live catalog.

Actual capped run: 2.77 s elapsed, 20,496 KiB peak RSS, 69,295-byte weights;
same seed, Python and training bytes reproduced weights byte for byte.
Six unit tests and 14 CLI controls passed (including renamed/reordered menu,
unknown actual price despite free reference price, hard constraints, language,
OOD, empty menu and exact tie); malformed input was rejected with exit 2.
Initial `prlimit --as=250000000` failed on this Python build; the successful
run used the 240 MiB resident cgroup limit, no swap, one CPU and nice 15.

## Add privately audited data

The 171 historical selections were not used or inspected. A past pick is
not ground truth for quality or successful execution. Privately reconstruct a
sanitized task and the actual eligible alternatives at decision time; audit
the tool/context/cost facts and label an adequate choice or genuine abstention.
Drop unresolved rows. Redact identities, code, tokens and private text before
creating records. Keep IDs uninformative; keep a separate private ID map if
needed. Don't commit inputs, weights or evaluation output from private data:
hashed features and digests do not guarantee anonymization.

Group splits by task/template and model/profile family before fitting. Include
new groups, mixed tasks, equal prices, varying objectives and failed options.
Select settings on dev; use a new untouched challenge for each release
iteration, not another seed over the same templates. To retrain, validate the
audited labeled JSONL, combine it with vetted bootstrap **training** rows if
useful, then fit from scratch to a new weights path. The current version does
not support continuing from an optimizer checkpoint. Any future paid labels
must be separately approved and imported as already audited offline JSONL;
there is no networking workflow here.
