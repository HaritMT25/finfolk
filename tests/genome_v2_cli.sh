#!/bin/bash
set -euo pipefail
BIN=${1:?binary}
WORK=${2:?scratch}
mkdir -p "$WORK"
cd "$WORK"
run() { "$BIN" --no-render --headless 1 --population 3 --min-pop 0 --seed 42 --name g2 "$@" >run.log 2>&1; }
policy=(--genome-version 2 --brain-eval-version 2 --weight-mutation-mode saturating)
for length in --genome-min --genome-max --genome-init-min --genome-init-max; do
    for token in 80junk 80.5 9999999999999999999999999999 '' 0x50; do
        for order in first last; do
            args=("${policy[@]}" "$length" "$token")
            if [ "$order" = first ]; then args=("$length" "$token" "${policy[@]}"); fi
            if run "${args[@]}" --save-checkpoint forbidden.json; then echo "FAIL accepted $length $token $order"; exit 1; fi
            test ! -e forbidden.json
        done
    done
done
# A later valid duplicate must not erase an earlier malformed token.
if run --genome-version 1 --genome-max 80junk "${policy[@]}" --genome-max 80; then exit 1; fi
run "${policy[@]}" --bias-genes --save-checkpoint v2.json
run --load-checkpoint v2.json --save-checkpoint resumed.json
python3 - <<'PY'
import json
for name in ['v2.json','resumed.json']:
    j=json.load(open(name));assert j['formatVersion']==3
    assert j['brainPolicy']['metadataVersion']==2
    assert j['config']['genomeVersion']==2
PY
# Policy flags on resume must never be silently discarded, even at defaults.
for args in '--genome-version 2' '--brain-eval-version 2' '--bias-genes' '--hidden-neurons 12' '--weight-mutation-mode saturating'; do
    for order in first last; do
        resume=(--load-checkpoint v2.json $args)
        if [ "$order" = first ]; then resume=($args --load-checkpoint v2.json); fi
        if run "${resume[@]}" --save-checkpoint forbidden.json; then exit 1; fi
        grep -q 'use genome_v2_convert' run.log
        test ! -e forbidden.json
    done
done
# Existing complete-token truncation for v1 and PR1 saturation remains.
run --genome-version 1 --genome-max 80junk
run --genome-version 1 --weight-mutation-mode saturating --genome-max 80junk
# Defaults follow the final parsed schema, including accepted integer spellings.
run --genome-version 01 --save-checkpoint zero-one.json
run --genome-version 1 --genome-version 2 --save-checkpoint last-two.json
run --genome-version 2 --genome-version 1 --save-checkpoint last-one.json
run --weight-mutation-mode saturating --brain-eval-version 2 --bias-genes --genome-version 1 --genome-version 2 --save-checkpoint explicit.json
if run --genome-version +1; then exit 1; fi
grep -q 'requires a complete integer' run.log
python3 - <<'PY'
import json
for name in ['zero-one.json', 'last-one.json']:
    j=json.load(open(name)); assert j['formatVersion']==1
    assert not j['config'].get('biasGenes', False)
for name in ['last-two.json', 'explicit.json']:
    j=json.load(open(name)); assert j['formatVersion']==3
    assert j['config']['genomeVersion']==2 and j['config']['biasGenes']
    assert j['config']['brainEvalVersion']==2 and j['config']['weightMutationMode']=='saturating'
PY
echo 'genome v2 CLI: PASS'
