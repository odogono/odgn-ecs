#!/bin/sh
# Filters a fresh clone of Hero World at SOURCE down to the ECS history
# (odogono/odgn-ecs#1). Writes /tmp/ecs-import/source.
set -eu
SOURCE=11d2315a
work=/tmp/ecs-import
rm -rf "$work/source"
git clone -q https://github.com/odogono/hero-world.git "$work/source"
cd "$work/source"
SOURCE=$(git rev-parse 11d2315)
git checkout -q -B main "$SOURCE"
git for-each-ref --format='%(refname)' | grep -v '^refs/heads/main$' | xargs -n1 git update-ref -d
git remote remove origin

git filter-repo --force \
  --path test-entity/ \
  --path packages/ecs/ --path packages/ecs-talk/ --path packages/ecs-engine/ \
  --path packages/odgn_ecs/ --path packages/odgn_edl/ \
  --path packages/odgn_ecs_talk/ --path packages/odgn_ecs_engine/ \
  --path packages/arcade/ --path spec/ecs/ --path spec/ecs-baseline/ \
  --path packages/helpers/src/log.ts --path packages/helpers/src/string.ts \
  --path packages/helpers/src/hash.ts --path packages/helpers/src/file.ts \
  --path packages/helpers/src/uuid.ts \
  --path packages/helpers/src/__test__/hash.test.ts \
  --path packages/helpers/src/__test__/string.test.ts \
  --path packages/helpers/src/__test__/uuid.test.ts \
  --commit-callback '
import re
msg = commit.message.decode("utf-8")
# Hero World issue and PR numbers, which would otherwise link to odgn-ecs
msg = re.sub(r"(?<![\w/#-])#(\d+)\b", r"odogono/hero-world#\1", msg)
msg = msg.rstrip("\n") + "\n\nHero-World-Commit: " + commit.original_id.decode() + "\n"
commit.message = msg.encode("utf-8")
'
echo "filtered $(git rev-list --count main) commits from $SOURCE"
